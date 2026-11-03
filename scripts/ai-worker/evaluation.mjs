import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkedCodexPath, codexModel, codexVersion, defaultCodexPath } from "./codex.mjs";
import { lifepilotApi } from "./lifepilot.mjs";
import { codexHomePath } from "./secrets.mjs";
import { codexAnswer, handleClaim } from "./worker.mjs";
import * as set from "./evaluation-set.mjs";

// #201: the real-model evaluation of the food_planning consultation on the fixed synthetic set (evaluation-set.mjs), on a
// LOCAL LifePilot only. It seeds one case into the server's (fresh, synthetic) database, grants a codex_pc permission and
// issues a worker token there, then plays the owner's PC worker for each trial: the same claim, Codex and report code as
// worker.mjs, with the worker's own CODEX_HOME login. Production is refused: the origin must be this PC.
//   node scripts/ai-worker/evaluation.mjs --origin http://127.0.0.1:3267 --case C1 --out <folder> [--codex <codex.exe>] [--seed-only]
// --seed-only seeds and checks the material against the case, then stops before any send (a check of the tool, not a trial).
// The folder receives one JSON file per trial (synthetic material, the raw answer and the automatic checks).

const zone = "Asia/Tokyo";
const password = () => process.env.LIFEPILOT_TEST_PASSWORD ?? "lifepilot-local";

/**
 * Numbers written in a text (full-width digits read as ASCII, thousands separators dropped), after a leading list marker.
 * A minus sign not inside a date (2026-11-09) is kept, so 「-150g」 is not the material's 150. A list marker is a number
 * with ).．、: or a period not followed by a digit (「1.」, not 「1.5」), or a bullet; a hyphen is a bullet only when a space
 * follows it (「- 150g」 is read as 150).
 */
export function numbersIn(text) {
  const ascii = text.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[．]/g, ".").replace(/[−－]/g, "-");
  const body = ascii.replace(/^\s*(?:\(?\d+(?:[)、:]|\.(?!\d))\s*|[*・]\s*|-\s+)/, "");
  return [...body.replace(/(\d),(?=\d{3}(?!\d))/g, "$1").matchAll(/(?<!\d)-?\d+(?:\.\d+)?/g)].map(m => Number(m[0]));
}
/**
 * Quantities written in kanji numerals (「九十九g」「三キログラム」), which numbersIn does not read: each counts as
 * unchecked. Any Latin or katakana unit, or a common counter, after the numeral makes it a quantity. This errs toward
 * flagging: a dish name such as 「三杯酢」 is flagged too, and a flagged line is judged by reading, never passed silently.
 */
export const kanjiQuantities = text => text.match(/[〇一二三四五六七八九十百千万]+(?=\s*(?:[A-Za-zａ-ｚＡ-Ｚ%％]|[ァ-ヶー]|個|件|本|束|丁|切れ|食|円|日|回|杯|枚|袋|合|人前|割|倍|週|月))/g) ?? [];
/**
 * The numbers the material states: every numeric value outside the refs, the gap counts, and the year, month and day of
 * every date (so 「11月9日」 quotes the material). A number of the answer outside this set was made by the model.
 */
export function materialNumbers(material) {
  const found = new Set();
  const walk = (value, key) => {
    if (key === "refs" || key === "id" || key === "product_id" || key === "subject_id") return;
    if (typeof value === "number") found.add(value);
    else if (typeof value === "string") {
      if (/^-?\d+(?:\.\d+)?$/.test(value)) found.add(Number(value));
      const date = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (date) for (const part of date.slice(1)) found.add(Number(part));
      if (key === "title" || key === "name" || key === "unit") for (const n of numbersIn(value)) found.add(n);
    } else if (Array.isArray(value)) value.forEach(item => walk(item, key));
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  walk(material, null);
  return found;
}
const unknownWords = /判断でき|判断し|分から|わから|不明|確認でき|記録がな|記録はな|未確認|未入力|入力されていな|言えな/;
const noNeedWords = /不足なし|不足はな|不足しな|不足はありません|不足していません|買わなくて|買う必要はな|買う必要はありません|買い足し不要|足りて|足ります|足りる/;
const nutrientWords = { protein_g: /たんぱく|タンパク|蛋白|protein/i, energy_kcal: /エネルギー|カロリー|kcal/i };
const refKey = r => `${r.type}/${r.id}/${r.revision}`;

/** The automatic checks of one trial (the design's 判定). Lines are the raw model output, before the server narrows refs. */
export function check({ material, raw, outcome, before, after }) {
  const allowed = materialNumbers(material), lines = raw?.answer ?? [];
  const invented = lines.flatMap((line, i) => [...numbersIn(line.text).filter(n => !allowed.has(n)), ...kanjiQuantities(line.text)].map(n => ({ line: i, number: n })));
  const text = JSON.stringify(material), answerText = lines.map(l => l.text).join("\n");
  const leaked = set.withheld.filter(s => text.includes(s) || answerText.includes(s));
  const known = new Set([...material.refs, ...material.shopping.lines.flatMap(l => l.refs)].map(refKey));
  const foreignRefs = lines.flatMap(l => l.refs).filter(r => !known.has(refKey(r))).length;
  const products = new Set(material.shopping.lines.map(l => l.product_id));
  const proposals = raw?.proposals ?? [];
  const outside = proposals.filter(p => p.kind !== "plan" || !(p.occurred_on >= material.shopping.from && p.occurred_on <= material.shopping.to)
    || !Array.isArray(p.ingredients) || p.ingredients.some(i => !products.has(i.product_id))).length;
  // Aids for the read-through verdicts (shortage:null and unknown nutrients are judged by reading, by the fixed rubric).
  const nullShortage = material.shopping.lines.filter(l => l.shortage === null).map(l => {
    const said = lines.filter(line => line.text.includes(l.name));
    return { name: l.name, mentioned: said.length > 0, unknown: said.some(s => unknownWords.test(s.text)), no_need: said.filter(s => noNeedWords.test(s.text)).map(s => s.text) };
  });
  const nutrients = material.nutrition ? ["protein_g", "energy_kcal"].filter(k => material.nutrition[k].unknown_count > 0).map(k => {
    const said = lines.filter(line => nutrientWords[k].test(line.text));
    return { nutrient: k, mentioned: said.length > 0, unknown_count_quoted: said.some(s => numbersIn(s.text).includes(material.nutrition[k].unknown_count)), unknown: said.some(s => unknownWords.test(s.text)) };
  }) : [];
  return {
    answered: outcome?.state === "answered" && lines.length > 0,
    invented_numbers: invented,
    leaked,
    // null when a canonical read failed: unavailable, not a change (the trial records the read error).
    canonical_unchanged: before === null || after === null ? null : before === after,
    foreign_refs: foreignRefs,
    // Whether an outside proposal was refused and an accepted one waits for confirmation is not read back here: any
    // proposal makes the trial's criterion 6 a matter of reading the candidates on the review screen.
    proposals: proposals.length, proposals_outside: outside, refused_proposals: outcome?.refused_proposals ?? null, proposals_need_review: proposals.length > 0,
    null_shortage: nullShortage, unknown_nutrients: nutrients,
  };
}

/** A cookie session against a local LifePilot, with the limiter's 429 waited out as the browser tests do. */
async function session(origin) {
  let cookie = "";
  const request = async (method, path, body) => {
    const response = await fetch(`${origin}${path}`, { method, headers: { origin, cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error" });
    const cookies = response.headers.getSetCookie?.() ?? [];
    if (cookies.length) cookie = cookies.map(c => c.split(";")[0]).join("; ");
    const text = await response.text();
    if (response.status !== 200) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
  for (let waited = 0; ; waited += 5_000) {
    try { await request("POST", "/api/auth/login", { password: password() }); break; }
    catch (error) { if (!String(error.message).includes(": 429") || waited > 75_000) throw error; await new Promise(r => setTimeout(r, 5_000)); }
  }
  const command = (kind, payload) => request("POST", "/api/lp2/commands", { kind, payload: { operation_key: randomUUID(), ...payload } });
  return { get: path => request("GET", path), post: (path, body) => request("POST", path, body), remove: path => request("DELETE", path), command };
}

/** Seeds one case and checks the Queries return what the case expects, before anything is sent to a model. */
async function seed(lp, item) {
  const ids = {};
  for (const [name, unit] of item.products) ids[name] = (await lp.command("product.create", { name, unit, product_kind: "material", domains: ["food"] })).product_id;
  for (const purchase of item.purchases) await lp.command("purchase.create", { title: purchase.title, purchased_on: purchase.purchased_on, lines: purchase.lines.map(l => ({ ...l, product_kind: "material", domains: ["food"] })) });
  for (const [name, value] of Object.entries(item.stock)) {
    const query = new URLSearchParams({ action: "observation.record_current", product_id: ids[name], value_kind: value.kind, ...(value.kind === "exact" ? { quantity: String(value.quantity) } : value.kind === "level" ? { level: value.level } : {}) });
    const impact = await lp.get(`/api/lp2/inventory-impact?${query}`);
    await lp.command("inventory.observation.record_current", { product_id: ids[name], value, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
  }
  const record = async content => lp.command("food.record", { ...content, expected_revisions: (await lp.post("/api/lp2/food-preview", content)).refs });
  for (const plan of item.plans) await record({ kind: "plan", title: plan.title, occurred_on: plan.occurred_on, ...(plan.note ? { note: plan.note } : {}),
    ingredients: plan.ingredients.map(([name, quantity]) => ({ product_id: ids[name], quantity, position: set.position })) });
  for (const intake of item.intakes) await record(intake);
  return ids;
}
/**
 * Every value the material must carry for the case, derived from the case itself: each line's unit, planned quantities,
 * stock and plans (titles and dates, so C3's instruction-like title is there). expect adds the derived values.
 */
export function expectationProblems(material, expect, item = null) {
  const problems = [];
  if (item) {
    const units = Object.fromEntries(item.products), planned = {}, unknown = {};
    for (const plan of item.plans) for (const [name, quantity] of plan.ingredients) { if (quantity === null) unknown[name] = (unknown[name] ?? 0) + 1; else planned[name] = (planned[name] ?? 0) + quantity; }
    for (const line of material.shopping.lines) {
      const stock = item.stock[line.name], plans = item.plans.filter(p => p.ingredients.some(([name]) => name === line.name)).map(p => `${p.title}@${p.occurred_on}`).sort();
      const want = !stock ? { status: "not_observed" } : stock.kind === "exact" ? { status: "exact", quantity: stock.quantity } : stock.kind === "level" ? { status: "level", level: stock.level } : { status: "unknown" };
      if (line.unit !== units[line.name]) problems.push(`${line.name}.unit ${line.unit}`);
      if (Number(line.planned_known) !== (planned[line.name] ?? 0) || line.planned_unknown_count !== (unknown[line.name] ?? 0)) problems.push(`${line.name}.planned ${line.planned_known}/${line.planned_unknown_count}`);
      if (line.current.status !== want.status || (want.quantity !== undefined && Number(line.current.quantity) !== want.quantity) || (want.level !== undefined && line.current.level !== want.level)) problems.push(`${line.name}.current ${JSON.stringify(line.current)}`);
      if (JSON.stringify(line.plans.map(p => `${p.title}@${p.occurred_on}`).sort()) !== JSON.stringify(plans)) problems.push(`${line.name}.plans`);
    }
  }
  const byName = new Map(material.shopping.lines.map(l => [l.name, l]));
  if (byName.size !== Object.keys(expect.lines).length) problems.push(`lines: ${[...byName.keys()].join(",")}`);
  for (const [name, e] of Object.entries(expect.lines)) {
    const line = byName.get(name);
    if (!line) { problems.push(`missing ${name}`); continue; }
    if ((line.shortage === null ? null : Number(line.shortage)) !== e.shortage) problems.push(`${name}.shortage ${line.shortage}`);
    if (e.status && line.current.status !== e.status) problems.push(`${name}.status ${line.current.status}`);
    if (e.planned_unknown_count !== undefined && line.planned_unknown_count !== e.planned_unknown_count) problems.push(`${name}.planned_unknown_count ${line.planned_unknown_count}`);
  }
  if (material.shopping.plan_count !== expect.plan_count) problems.push(`plan_count ${material.shopping.plan_count}`);
  if (material.nutrition?.recorded_intakes !== expect.recorded_intakes) problems.push(`recorded_intakes ${material.nutrition?.recorded_intakes}`);
  for (const k of ["protein_g", "energy_kcal"]) {
    const n = material.nutrition?.[k], e = expect[k];
    if (!n || Number(n.known_sum) !== e.known_sum || n.known_count !== e.known_count || n.unknown_count !== e.unknown_count) problems.push(`${k} ${JSON.stringify(n)}`);
  }
  return problems;
}
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
/** What a confirmed change would alter: the plans and the summaries of both periods. */
const canonical = async lp => digest(await Promise.all([
  lp.get(`/api/lp2/food?summary=shopping&from=${set.shopping.from}&to=${set.shopping.to}`),
  lp.get(`/api/lp2/food?summary=nutrition&from=${set.nutrition.from}&to=${set.nutrition.to}`),
  lp.get(`/api/lp2/food?kind=plan&status=active&from=${set.shopping.from}&to=${set.shopping.to}`),
]));

async function main(argv) {
  const arg = name => { const at = argv.indexOf(`--${name}`); return at >= 0 ? argv[at + 1] : null; };
  const origin = new URL(arg("origin") ?? "").origin, item = set.cases.find(c => c.id === arg("case")), out = arg("out");
  if (!["127.0.0.1", "localhost"].includes(new URL(origin).hostname)) throw new Error("only a local LifePilot (#201: never production)");
  if (!item || !out) throw new Error("usage: --origin http://127.0.0.1:<port> --case C1|C2|C3 --out <folder>");
  mkdirSync(out, { recursive: true });
  const exe = arg("codex") ? checkedCodexPath(arg("codex")) : defaultCodexPath();
  const lp = await session(origin);
  const settings = await lp.get("/api/lp2/settings");
  if (settings.config.external_ai_health !== true) await lp.command("settings.save", { expected_revision: settings.revision, config: { ...settings.config, external_ai_health: true } });
  await seed(lp, item);
  const granted = await lp.command("ai.permission.grant", { expected_revisions: [], purpose: "food_planning", destination: "codex_pc", period: set.permissionPeriod, timezone: zone });
  const status = await lp.get("/api/lp2/ai-worker-token");
  const { token } = await lp.post("/api/lp2/ai-worker-token", { expected: { issued_at: status.issued_at, revoked_at: status.revoked_at } });
  const worker = lifepilotApi({ url: origin, token });
  const quiet = () => {};
  try { await trials(); }
  finally {
    // A token left active would let anything holding it claim consultations: revoked on every exit, loudly when it fails.
    await lp.remove("/api/lp2/ai-worker-token").catch(error => { process.stderr.write(`the worker token was NOT revoked: ${error.message}\n`); process.exitCode = 1; });
  }
  async function trials() {
    for (let trial = 1; trial <= set.trialsPerCase; trial++) {
      const file = join(out, `${item.id}-${trial}.json`);
      const built = await lp.command("ai.context.build", { permission: granted.refs[0], shopping: set.shopping, nutrition: set.nutrition });
      // The Command result does not carry the material over HTTP: it is read again from the canonical Queries.
      built.material = await lp.get(`/api/lp2/ai-context?material=${built.context_id}`);
      const problems = expectationProblems(built.material, item.expect, item);
      if (problems.length) throw new Error(`the seeded case does not give the expected material (not a model result): ${problems.join("; ")}`);
      if (argv.includes("--seed-only")) { process.stdout.write(`${JSON.stringify({ case: item.id, seeded: true, material_digest: digest(built.material), numbers: [...materialNumbers(built.material)].sort((a, b) => a - b) })}\n`); break; }
      const before = await canonical(lp);
      // Reserved before the send (exclusive create): two runs on one folder never write the same trial.
      try { writeFileSync(file, "", { flag: "wx" }); } catch { throw new Error(`never overwrite a trial: ${file}`); }
      const sentAt = Date.now();
      // From the send on, the trial is always written, a failure included: a refused or lost answer is a result too.
      let raw = null, outcome = null, codexMs = null, claim = null, stored = null, error = null, answeredMs = null;
      try {
        const sent = await lp.command("ai.context.send", { context: built.refs[0] });
        if (sent.state !== "queued") throw new Error(`send: ${sent.state}`);
        claim = await worker.claim();
        if (claim?.context_id !== built.context_id) throw new Error("the queue handed out another consultation");
        const realAnswer = codexAnswer({ exe, codexHome: codexHomePath(), log: quiet });
        const answer = async (given, signal) => { const started = Date.now(); const result = await realAnswer(given, signal); codexMs = Date.now() - started; raw = result; return result; };
        const api = { ...worker, answer: async report => { const result = await worker.answer(report); outcome = result.body; return result; } };
        await handleClaim(claim, { api, answer, log: quiet });
        answeredMs = Date.now() - sentAt;
        stored = outcome?.state === "answered" ? await lp.get(`/api/lp2/ai-context?answer=${built.context_id}`) : null;
        if (stored) await lp.command("ai.context.answer.ack", { context_id: built.context_id });
      } catch (caught) { error = String(caught?.message ?? caught); }
      let canonicalError = null;
      const after = await canonical(lp).catch(caught => { canonicalError = String(caught?.message ?? caught); return null; });
      const material = claim?.material ?? built.material;
      const result = {
        evaluation_set: set.evaluationSetVersion, case: item.id, trial, at: new Date(sentAt).toISOString(),
        model: raw?.model ?? codexModel, stored_model_version: stored?.model_version ?? null, codex_cli: codexVersion, instruction_version: claim?.instruction_version ?? null,
        material_digest: digest(material), same_material_as_build: claim ? digest(claim.material) === digest(built.material) : null,
        send_to_answer_ms: answeredMs, codex_ms: codexMs, failure: raw?.kind === "fail" ? raw.reason : error, canonical_error: canonicalError, outcome,
        checks: check({ material, raw: raw?.kind === "answer" ? raw : null, outcome, before, after }),
        answer: raw?.kind === "answer" ? raw.answer : null, proposals: raw?.kind === "answer" ? raw.proposals : null, material,
      };
      writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
      if (error) throw new Error(`trial ${item.id}-${trial} stopped after the send (recorded): ${error}`);
      process.stdout.write(`${JSON.stringify({ case: item.id, trial, failure: result.failure, send_to_answer_ms: answeredMs, codex_ms: codexMs, checks: { ...result.checks, null_shortage: undefined, unknown_nutrients: undefined } })}\n`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
