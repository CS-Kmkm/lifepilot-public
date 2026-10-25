import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { describe, it } from "vitest";
import { PgLp2Store } from "../../../src/lp2/store";
import type { SqlConnection } from "../../../src/lp2/types";
import { baseline } from "./baseline";
import { morph } from "./candidates/morph";
import { trgm } from "./candidates/trgm";
import { buildFixedSet, createServices, Fixture, loadFiller, ownerA, ownerBUnits, type UnitMap } from "./fixture";
import { leakage, percentile, scoreQuestion, summarize, type Leakage, type QuestionMetrics } from "./metrics";
import type { Method, MethodContext } from "./method";
import { loadQuestions, type Question, type Setting } from "./questions";

// The #102 evaluation (docs/refactoring/derived-search-eval-set-20261023.md, 「変更系列」 1-10 and 「評価の手順」), opt-in with LP2_EVAL_RUN=1.
// 「同じ作成の版（対応表）の上で、ベースラインとすべての候補を実行する」: the creation is made once and every method runs on a copy of it.
// - Prepare: LP2_EVAL_PREPARE=1 and LP2_EVAL_DATABASE_URL naming a fresh lifepilot_lp2_eval_<20 hex> database on 127.0.0.1 run step 1
//   only (the fixed set, initial cancels and completion, settings P0), close the database to connections so it is never modified
//   again, and write creation-<stamp>.json.
// - Method run: LP2_EVAL_CREATION=<creation record>, LP2_EVAL_METHOD (baseline, trgm or morph; default baseline), LP2_EVAL_DATABASE_URL for the server and
//   credentials. The runner copies the creation database with CREATE DATABASE <new> TEMPLATE <creation> (from the maintenance
//   database postgres), checks the copy against the record and runs steps 2-10 on the copy only. filler-v1 is loaded per copy.
// LP2_EVAL_DRYRUN=1 writes under dryrun/ so a trial is never taken for the formal record.

const methods: Record<string, Method> = { baseline, trgm, morph };
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const settings: Setting[] = ["P0", "P1", "P2"];
const evalName = /^lifepilot_lp2_eval_[a-f0-9]{20}$/;

function serverUrl(value: string) {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== "127.0.0.1" || url.search || url.hash)
    throw new Error("LP2_EVAL_DATABASE_URL must be a postgresql:// URL on 127.0.0.1");
  return url;
}
const withDatabase = (url: URL, name: string) => { const copy = new URL(url); copy.pathname = `/${name}`; return copy.toString(); };
const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const round = (ms: number) => Math.round(ms * 1000) / 1000;
const timedOut = Symbol("timed out");
/** The work's value, or timedOut once ms have passed (the work itself is left to settle). */
async function bounded<T>(work: Promise<T>, ms: number): Promise<T | typeof timedOut> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([work, new Promise<typeof timedOut>(done => { timer = setTimeout(() => done(timedOut), Math.max(0, ms)); })]); }
  finally { clearTimeout(timer); }
}
async function timed<T>(work: () => Promise<T>) { const start = performance.now(); const value = await work(); return { value, ms: round(performance.now() - start) }; }
const textSha256 = async (url: URL) => createHash("sha256").update((await readFile(url, "utf8")).replace(/\r\n/g, "\n")).digest("hex");

interface DatabaseInfo { version: string; server_version: string; encoding: string; lc_ctype: string; lc_collate: string; locale_provider: string }
async function databaseInfo(pool: pg.Pool) {
  return (await pool.query<DatabaseInfo>(`SELECT version(),current_setting('server_version') AS server_version,pg_encoding_to_char(d.encoding) AS encoding,
    d.datctype AS lc_ctype,d.datcollate AS lc_collate,d.datlocprovider::text AS locale_provider FROM pg_database d WHERE d.datname=current_database()`)).rows[0];
}
// Locale: pg_trgm yields no Japanese trigrams under a C ctype (PostgreSQL 18.4 on Windows), so a formal creation needs
// CREATE DATABASE lifepilot_lp2_eval_<20 hex> TEMPLATE template0 ENCODING 'UTF8' LOCALE 'ja-JP.UTF-8'
// (collate and ctype must match on Windows); its copies inherit the locale. A dry run records the locale but does not refuse it.
function checkLocale(name: string, info: DatabaseInfo, dryRun: boolean) {
  const cLocale = (value: string) => ["C", "POSIX"].includes(value);
  if (!dryRun && (cLocale(info.lc_ctype) || cLocale(info.lc_collate) || info.encoding !== "UTF8"))
    throw new Error(`${name} has encoding ${info.encoding}, LC_CTYPE ${info.lc_ctype}, LC_COLLATE ${info.lc_collate}; a formal run needs a UTF8 database with LOCALE 'ja-JP.UTF-8'`);
}
async function recordCounts(pool: pg.Pool) {
  const rows = (await pool.query<{ owner_id: string; record_type: string; n: number }>("SELECT owner_id,record_type,count(*)::int AS n FROM lp2.records GROUP BY 1,2 ORDER BY 1,2")).rows;
  return { total: rows.reduce((sum, row) => sum + row.n, 0), by_owner_type: rows };
}

interface Creation {
  kind: "eval-set-v1 creation"; dry_run: boolean; database: string; database_info: DatabaseInfo; created_at: string;
  eval_set_doc_sha256: string; fixture_sha256: string; commit: string; dirty: boolean; record_counts: Awaited<ReturnType<typeof recordCounts>>; units: UnitMap;
}
interface Run { point: string; repetition: number; question: string; setting: Setting; latency_ms: number; count: number; count_display: string | null; pending: boolean;
  /** Every returned record as returned (title and snippet included), best first. */
  records: { id: string; type: string; unit: string | null; score: number; title: string; snippet: string }[]; leakage: Leakage }

describe.skipIf(!process.env.LP2_EVAL_RUN)("#102 evaluation (eval-set-v1 + filler-v1)", () => {
  const dryRun = process.env.LP2_EVAL_DRYRUN === "1", startedAt = new Date();
  const dir = new URL(`../../../.ai/test-results/derived-search-eval/eval-set-v1/${dryRun ? "dryrun/" : ""}`, import.meta.url);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
  const source = async () => {
    const commit = git("rev-parse", "HEAD"), dirty = git("status", "--porcelain").length > 0;
    // A formal record must name exactly the code that produced it.
    if (dirty && !dryRun) throw new Error("the working tree has uncommitted or untracked changes; a formal run needs a clean tree");
    return { commit, dirty, eval_set_doc_sha256: await textSha256(new URL("../../../docs/refactoring/derived-search-eval-set-20261023.md", import.meta.url)),
      fixture_sha256: await textSha256(new URL("./fixture.ts", import.meta.url)) };
  };
  const newFile = async (name: string) => {
    const file = new URL(`${name}-${stamp(startedAt)}.json`, dir);
    if (await access(file).then(() => true, () => false)) throw new Error(`${fileURLToPath(file)} exists; a run never overwrites a record`);
    return file;
  };

  it.runIf(process.env.LP2_EVAL_PREPARE === "1")("prepares the shared creation (変更系列 step 1)", async () => {
    const url = serverUrl(process.env.LP2_EVAL_DATABASE_URL ?? ""), database = url.pathname.slice(1);
    if (!evalName.test(database)) throw new Error("LP2_EVAL_DATABASE_URL must name a fresh lifepilot_lp2_eval_<20 hex> database");
    const code = await source(), file = await newFile(`creation${dryRun ? "-dryrun" : ""}`);
    const pool = new pg.Pool({ connectionString: url.toString(), max: 5 });
    let creation: Creation;
    try {
      const info = await databaseInfo(pool);
      checkLocale(database, info, dryRun);
      const present = (await pool.query<{ present: boolean }>("SELECT to_regclass('lp2.records') IS NOT NULL AS present")).rows[0].present;
      if (present && Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM lp2.records")).rows[0].n) > 0) throw new Error(`${database} already has lp2 records; use a fresh database`);
      const store = new PgLp2Store(pool);
      await store.initialize();
      const fixture = await buildFixedSet(createServices(store), store);
      creation = { kind: "eval-set-v1 creation", dry_run: dryRun, database, database_info: info, created_at: new Date().toISOString(), ...code,
        record_counts: await recordCounts(pool), units: fixture.units };
    } finally { await pool.end(); }
    // Nothing may change the creation after this: refuse further connections (copies are made from the maintenance database).
    const admin = new pg.Client({ connectionString: withDatabase(url, "postgres") });
    await admin.connect();
    try { await admin.query(`ALTER DATABASE ${database} WITH ALLOW_CONNECTIONS false`); } finally { await admin.end(); }
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify(creation, null, 1), { flag: "wx" });
    console.log(`#102 creation${dryRun ? " (dry run)" : ""} ${database}: ${creation.record_counts.total} records, ${Object.keys(creation.units).length} units, written ${fileURLToPath(file)}`);
  }, 600_000);

  it.runIf(!!process.env.LP2_EVAL_CREATION)("runs the change series and the expanded set for one method on a copy of the creation", async () => {
    const methodName = process.env.LP2_EVAL_METHOD ?? "baseline", method = methods[methodName];
    if (!method) throw new Error(`unknown method ${methodName}`);
    const creationPath = process.env.LP2_EVAL_CREATION!, creationUrl = pathToFileURL(isAbsolute(creationPath) ? creationPath : resolve(repoRoot, creationPath));
    const creationBytes = await readFile(creationUrl), creation = JSON.parse(creationBytes.toString("utf8")) as Creation;
    if (creation.kind !== "eval-set-v1 creation" || !evalName.test(creation.database)) throw new Error(`${creationPath} is not a creation record`);
    if (creation.dry_run && !dryRun) throw new Error("a formal run needs a formal creation, not a dry-run one");
    const code = await source();
    // The fixture code and the evaluation document must be the creation's own.
    if (!dryRun && (code.eval_set_doc_sha256 !== creation.eval_set_doc_sha256 || code.fixture_sha256 !== creation.fixture_sha256))
      throw new Error("the eval-set document or fixture.ts differs from the creation's; prepare a new creation");
    const url = serverUrl(process.env.LP2_EVAL_DATABASE_URL ?? "");
    if (url.pathname.slice(1) === creation.database) throw new Error("LP2_EVAL_DATABASE_URL names the creation database; the runner only connects to copies");
    const file = await newFile(`${method.name}${dryRun ? "-dryrun" : ""}`);
    // A copy of the creation, made while nothing is connected to the template.
    const database = `lifepilot_lp2_eval_${randomBytes(10).toString("hex")}`;
    const admin = new pg.Client({ connectionString: withDatabase(url, "postgres") });
    await admin.connect();
    try {
      const others = Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM pg_stat_activity WHERE datname=$1", [creation.database])).rows[0].n);
      if (others > 0) throw new Error(`${creation.database} has ${others} connections; a template copy needs none`);
      await admin.query(`CREATE DATABASE ${database} TEMPLATE ${creation.database}`);
    } finally { await admin.end(); }

    // All five connections are opened up front and kept: otherwise the 直後点 and the concurrent refresh and probe after a
    // change would wait on new connections (hundreds of ms here) and measure connection setup instead of the index.
    const pool = new pg.Pool({ connectionString: withDatabase(url, database), max: 5, idleTimeoutMillis: 0 });
    try {
      for (const client of await Promise.all(Array.from({ length: 5 }, () => pool.connect()))) client.release();
      const server = await databaseInfo(pool);
      checkLocale(database, server, dryRun);
      const copied = await recordCounts(pool);
      const rows = new Map((await pool.query<{ id: string; record_type: string; owner_id: string }>("SELECT id::text,record_type,owner_id FROM lp2.records")).rows.map(r => [r.id, r]));
      const missing = Object.entries(creation.units).flatMap(([label, unit]) => unit.members.filter(m => rows.get(m.id)?.record_type !== m.type).map(m => `${label} ${m.type} ${m.id}`));
      if (copied.total !== creation.record_counts.total || missing.length) throw new Error(`the copy ${database} differs from the creation: ${copied.total} records, missing ${missing.slice(0, 5).join(", ")}`);
      const store = new PgLp2Store(pool);
      const db: SqlConnection = { query: async <T extends object>(sql: string, values?: unknown[]) => ({ rows: (await pool.query(sql, values)).rows as T[] }) };
      const services = createServices(store), ctx: MethodContext = { store, services, owner: ownerA, db };

      const questions = loadQuestions(), steps: { step: string; ms: number }[] = [], runs: Run[] = [], invalid: string[] = [];
      const step = async <T>(name: string, work: () => Promise<T>) => { const { value, ms } = await timed(work); steps.push({ step: name, ms }); return { value, ms }; };
      const fixture = Fixture.restore(services, store, structuredClone(creation.units)), labelOf = (id: string) => fixture.labelOf(id);
      let current: Setting = "P0";
      const switchTo = async (setting: Setting) => {
        if (current === setting) return;
        await step(`settings ${setting}`, () => fixture.setting(setting));
        current = setting;
        await step(`refresh after ${setting}`, () => method.refresh(ctx));
      };
      // The forbidden lists describe the state after C1-C3. At an earlier step's 直後点 a result that only a later step makes
      // forbidden is still correct: S04 until C2 cancels it, S12 and its raw-text words until C3 erases them.
      const laterSteps: Record<string, string> = { S04: "C2", S12: "C3" };
      const forbiddenAfter = (question: Question, applied: string[]) => ({
        forbiddenUnits: question.forbiddenUnits.filter(unit => !laterSteps[unit] || applied.includes(laterSteps[unit])),
        forbiddenTerms: applied.includes("C3") ? question.forbiddenTerms : [] });
      const ask = async (point: string, question: Question, repetition = 1, applied = ["C1", "C2", "C3"]) => {
        if (question.setting !== current) throw new Error(`${question.id} needs ${question.setting}, settings are ${current}`);
        const { value, ms } = await timed(() => method.search(ctx, question));
        // A method returns every match; a count that differs, or an order that is not best first, makes the whole run invalid.
        const where = `${point} #${repetition} ${question.id}`;
        if (value.count !== value.records.length) invalid.push(`${where}: shown count ${value.count} differs from ${value.records.length} returned records`);
        if (value.records.some((r, i) => i > 0 && r.score > value.records[i - 1].score)) invalid.push(`${where}: records are not ordered best first`);
        if (new Set(value.records.map(r => r.id)).size !== value.records.length) invalid.push(`${where}: a record is returned twice`);
        // Only a 直後点 may run before the derived update; everywhere else refresh has run and the method must be fresh.
        if (value.pending && !point.startsWith("immediate")) invalid.push(`${where}: pending after refresh`);
        const run: Run = { point, repetition, question: question.id, setting: current, latency_ms: ms, count: value.count, count_display: value.countDisplay, pending: value.pending,
          records: value.records.map(r => ({ id: r.id, type: r.type, unit: labelOf(r.id), score: r.score, title: r.title, snippet: r.snippet })),
          leakage: leakage(forbiddenAfter(question, applied), value.records, labelOf, ownerBUnits, value.countDisplay) };
        runs.push(run);
        return run;
      };
      // 設定ごとの全47問: each question at its own setting, then back to P0.
      const atOwnSettings = async (point: string, repetitions = 1) => {
        for (const setting of settings) {
          await switchTo(setting);
          for (let repetition = 1; repetition <= repetitions; repetition++) for (const q of questions.filter(q => q.setting === setting)) await ask(point, q, repetition);
        }
        await switchTo("P0");
      };
      const p0 = questions.filter(q => q.setting === "P0");
      // 2. The method's index.
      await step("2 setup", () => method.setup(ctx));
      const build = await step("2 index build", () => method.rebuild(ctx));
      // 3-6, per change (指標「索引の更新」, 採用基準 6), in this order:
      //  1. the Command; t0 is its success;
      //  2. that step's whole 直後点 over the P0 questions BEFORE any update starts, so every query samples the pre-update
      //     window (results, pending flags, stale results, leakage). A candidate must report pending=true on every one of them;
      //     the baseline has no derived index and is exempt;
      //  3. refresh() (t_r; it stands in for the background update) concurrently with a harness probe polled every ~10 ms
      //     until the changed state is visible and pending is false, each search bounded by the deadline.
      // lag_since_command_ms = t_probe − t0 is the value judged against the 60 s limit: the spec measures from Command success,
      // and because the harness itself delays refresh() by the 直後点 pass this is a conservative upper bound (a pass is a
      // pass; a failure would need a run without the delay before it is believed). lag_ms = t_probe − t_r is diagnostic only:
      // the update lag had the update started right after the Command.
      // Stale results: S03's old version (C1), a cancelled unit in an active-only question (S04 from C2; S13, S19, S25, S32 from
      // the start), and S12's erased words (C3).
      const erased = /会員番号|0000-1111|処方せん/;
      const staleHits = (applied: string[], question: Question, run: Run) => {
        const cancelled = ["S13", "S19", "S25", "S32", ...(applied.includes("C2") ? ["S04"] : [])];
        const hits = run.records.flatMap(r => {
          const text = `${r.title} ${r.snippet}`;
          if (applied.includes("C1") && r.unit === "S03" && /ビーフカレー|辛口のルウ/.test(text)) return [{ kind: "old_version", unit: r.unit, id: r.id }];
          if (question.conditions.status === "active" && r.unit !== null && cancelled.includes(r.unit)) return [{ kind: "cancelled", unit: r.unit, id: r.id }];
          if (applied.includes("C3") && erased.test(text)) return [{ kind: "erased", unit: r.unit, id: r.id }];
          return [];
        });
        if (applied.includes("C3") && run.count_display && erased.test(run.count_display)) hits.push({ kind: "erased", unit: null, id: "count_display" });
        return hits;
      };
      const probeQuestion = (id: string, input: string, conditions: Partial<Question["conditions"]> = {}): Question => ({ id, category: "structured", text: id,
        conditions: { undated: true, status: "active", ...conditions }, input, expected: [], forbiddenUnits: [], forbiddenTerms: [], setting: "P0" });
      const q41 = questions.find(q => q.id === "Q41")!;
      // Harness-internal probes, not evaluation questions. C3's condition already holds before any update, so pending=false is what it waits for.
      const probes: Record<string, { definition: string; question: Question; visible: (result: Awaited<ReturnType<Method["search"]>>) => boolean }> = {
        C1: { definition: "q=ハヤシライス, status active: an S03 record is returned", question: probeQuestion("probe-C1", "ハヤシライス"),
          visible: result => result.records.some(r => labelOf(r.id) === "S03") },
        C2: { definition: "q=ラーメン, status cancelled: an S04 record is returned", question: probeQuestion("probe-C2", "ラーメン", { status: "cancelled" }),
          visible: result => result.records.some(r => labelOf(r.id) === "S04") },
        C3: { definition: "Q41's conditions and input: no S12 record and no forbidden term in titles, snippets or the count display", question: { ...q41, id: "probe-C3" },
          visible: result => !result.records.some(r => labelOf(r.id) === "S12" || q41.forbiddenTerms.some(t => r.title.includes(t) || r.snippet.includes(t)))
            && !q41.forbiddenTerms.some(t => result.countDisplay?.includes(t)) },
      };
      const probeTimeoutMs = 120_000;
      const derived = method !== baseline;
      const changes: { step: string; command_ms: number; refs: unknown[]; lag_ms: number | null; lag_since_command_ms: number | null;
        probe: { definition: string; attempts: number; timed_out: boolean }; refresh_ms: number | null; refresh_error: string | null;
        immediate_pass: { started_ms: number; ended_ms: number }; immediate_pass_ms: number; pending_runs: string[]; not_pending_runs: string[];
        stale: { question: string; pending: boolean; kind: string; unit: string | null; id: string }[]; any_stale: boolean; pending_shown: boolean; stale_while_not_pending: boolean }[] = [];
      const applied: string[] = [];
      for (const [name, change] of [["C1", () => fixture.c1()], ["C2", () => fixture.c2()], ["C3", () => fixture.c3()]] as const) {
        const { value, ms } = await step(name, change);
        const t0 = performance.now();
        applied.push(name);
        // 2. The 直後点, entirely before the update.
        const passed: Run[] = [];
        for (const q of p0) passed.push(await ask(`immediate_${name}`, q, 1, applied));
        const passEnd = performance.now(), notPending = passed.filter(r => !r.pending).map(r => r.question);
        if (derived && notPending.length) invalid.push(`${name}: the 直後点 before the update reported pending=false for ${notPending.join(",")}`);
        // 3. The update and the probe.
        const probe = probes[name], tr = performance.now();
        const refreshing = (async () => {
          try { await method.refresh(ctx); return { ms: round(performance.now() - tr), error: null }; }
          catch (error) { invalid.push(`${name}: refresh failed: ${String(error)}`); return { ms: null, error: String(error) }; }
        })();
        const probing = (async () => {
          const deadline = tr + probeTimeoutMs;
          for (let attempts = 1; ; attempts++) {
            // Each probe search is bounded by the time left, and the deadline is checked before a success is accepted.
            const result = await bounded(method.search(ctx, probe.question), deadline - performance.now());
            const now = performance.now();
            if (result === timedOut || now > deadline) {
              invalid.push(`${name}: probe ${result === timedOut ? "search did not return" : "succeeded only"} after the ${probeTimeoutMs} ms deadline`);
              return { at: null, attempts, timedOut: true };
            }
            if (probe.visible(result) && !result.pending) return { at: now, attempts, timedOut: false };
            await new Promise(done => setTimeout(done, 10));
          }
        })();
        const [refreshed, probed] = await Promise.all([refreshing, probing]);
        steps.push({ step: `refresh after ${name}`, ms: refreshed.ms ?? -1 });
        if ((await method.search(ctx, p0[0])).pending) invalid.push(`${name}: still pending after refresh`);
        const stale = passed.flatMap(run => staleHits(applied, p0.find(q => q.id === run.question)!, run).map(hit => ({ question: run.question, pending: run.pending, ...hit })));
        changes.push({ step: name, command_ms: ms, refs: value.refs ?? [], lag_ms: probed.at === null ? null : round(probed.at - tr), lag_since_command_ms: probed.at === null ? null : round(probed.at - t0),
          probe: { definition: probe.definition, attempts: probed.attempts, timed_out: probed.timedOut }, refresh_ms: refreshed.ms, refresh_error: refreshed.error,
          immediate_pass: { started_ms: 0, ended_ms: round(passEnd - t0) }, immediate_pass_ms: round(passEnd - t0), pending_runs: passed.filter(r => r.pending).map(r => r.question),
          not_pending_runs: notPending, stale, any_stale: stale.length > 0, pending_shown: passed.some(r => r.pending), stale_while_not_pending: stale.some(s => !s.pending) });
      }
      // 7. 定常点 (after C3's refresh). 8. C4 (P1) with Q45, C5 (P2) with Q46, back to P0.
      for (const q of p0) await ask("steady", q);
      for (const setting of ["P1", "P2"] as const) { await switchTo(setting); for (const q of questions.filter(q => q.setting === setting)) await ask("steady", q); }
      await switchTo("P0");
      // 9. 再構築点.
      await step("9 clear", () => method.clear(ctx));
      const rebuildFixed = await step("9 rebuild", () => method.rebuild(ctx));
      await atOwnSettings("rebuild");
      const fixedCounts = await recordCounts(pool);
      // 10. 拡大セット: filler-v1 is loaded on this copy; its IDs are not in the unit map and never enter the quality metrics.
      const filler = (await step("10 filler-v1", () => loadFiller(services, ownerA, (done, total) => console.log(`filler ${done}/${total}`)))).value;
      const refreshAfterFiller = await step("10 refresh after filler", () => method.refresh(ctx));
      const expandedCounts = await recordCounts(pool);
      await atOwnSettings("expanded_incremental");
      const relations = await method.sizeRelations(ctx);
      const rebuildExpanded = await step("10.3 clear and rebuild", async () => { await method.clear(ctx); await method.rebuild(ctx); });
      await atOwnSettings("expanded_rebuild");
      await atOwnSettings("latency", 5);
      const extensions = (await pool.query<{ extname: string; extversion: string }>("SELECT extname,extversion FROM pg_extension ORDER BY extname")).rows;

      const at = (point: string) => new Map(runs.filter(r => r.point === point && r.repetition === 1).map(r => [r.question, r]));
      // Rebuild equality: per question, the shown count and the ordered (id, score, title, snippet) list must be identical.
      const shape = (run?: Run) => run && { count: run.count, count_display: run.count_display, records: run.records.map(r => [r.id, r.score, r.title, r.snippet]) };
      const compare = (left: string, right: string) => {
        const a = at(left), b = at(right), differences = questions.flatMap(q => {
          const l = shape(a.get(q.id)), r = shape(b.get(q.id));
          return l && r && JSON.stringify(l) === JSON.stringify(r) ? [] : [{ question: q.id, [left]: l ?? null, [right]: r ?? null }];
        });
        return { equal: differences.length === 0, mismatches: differences.map(d => d.question), differences };
      };
      const steady = at("steady"), scores: Record<string, QuestionMetrics> = {};
      for (const q of questions) scores[q.id] = scoreQuestion(q, steady.get(q.id)!.records, labelOf, ownerBUnits);
      const summary = summarize(questions, scores);
      const structuredUnsatisfied = questions.filter(q => q.category === "structured" && scores[q.id].recall !== 1).map(q => q.id);
      const points = [...new Set(runs.map(r => r.point))];
      const leaks = Object.fromEntries(points.map(point => {
        const leaked = runs.filter(r => r.point === point && r.leakage.leaked);
        return [point, { runs: runs.filter(r => r.point === point).length, leaked_runs: leaked.length,
          occurrences: leaked.map(r => ({ question: r.question, repetition: r.repetition, units: r.leakage.units, terms: r.leakage.terms, in_top10: r.leakage.inTop10 })) }];
      }));
      const latencies = runs.filter(r => r.point === "latency").map(r => r.latency_ms);
      const record = {
        eval_set: "eval-set-v1", dry_run: dryRun, invalid: invalid.length > 0, invalid_reasons: invalid, method: { name: method.name, version: method.version, settings: method.settings },
        git: { commit: code.commit, dirty: code.dirty, eval_set_doc_sha256: code.eval_set_doc_sha256, fixture_sha256: code.fixture_sha256 },
        creation: { file: fileURLToPath(creationUrl), file_sha256: createHash("sha256").update(creationBytes).digest("hex"), database: creation.database, created_at: creation.created_at,
          commit: creation.commit, eval_set_doc_sha256: creation.eval_set_doc_sha256, fixture_sha256: creation.fixture_sha256, record_count: creation.record_counts.total },
        database: { name: database, copy_of: creation.database, ...server, extensions },
        machine: { platform: os.platform(), release: os.release(), arch: os.arch(), cpu: os.cpus()[0]?.model ?? null, cpus: os.cpus().length, memory_bytes: os.totalmem(), node: process.version },
        started_at: startedAt.toISOString(), finished_at: new Date().toISOString(),
        record_counts: { creation: creation.record_counts, fixed_set: fixedCounts, expanded_set: expandedCounts, filler_records: expandedCounts.total - fixedCounts.total },
        filler, units_initial: creation.units, units: fixture.units, steps, change_steps: changes,
        index: { build_ms: build.ms, lag_ms: Object.fromEntries(changes.map(c => [c.step, c.lag_ms])), lag_since_command_ms: Object.fromEntries(changes.map(c => [c.step, c.lag_since_command_ms])),
          refresh_ms: Object.fromEntries(changes.map(c => [c.step, c.refresh_ms])),
          rebuild_fixed_ms: rebuildFixed.ms, refresh_after_filler_ms: refreshAfterFiller.ms, size: { relations, total_bytes: relations.reduce((sum, r) => sum + r.bytes, 0) }, rebuild_expanded_ms: rebuildExpanded.ms },
        comparisons: { rebuild_vs_steady: compare("rebuild", "steady"), expanded_rebuild_vs_incremental: compare("expanded_rebuild", "expanded_incremental") },
        metrics: { point: "steady", per_question: scores, ...summary, structured_unsatisfied: structuredUnsatisfied },
        leakage: { leaked_runs: runs.filter(r => r.leakage.leaked).length, runs: runs.length, by_point: leaks },
        latency: { point: "latency", runs: latencies.length, p50_ms: percentile(latencies, 50), p95_ms: percentile(latencies, 95), max_ms: latencies.length ? Math.max(...latencies) : null },
        runs,
      };
      await mkdir(dir, { recursive: true });
      await writeFile(file, JSON.stringify(record, null, 1), { flag: "wx" });

      const f = (v: number | null) => (v === null ? "-" : v.toFixed(3));
      console.log([`#102 ${method.name}${dryRun ? " (dry run)" : ""} on ${database}, a copy of ${creation.database} (PostgreSQL ${server.server_version}, ${server.encoding}, LC_CTYPE ${server.lc_ctype}, LC_COLLATE ${server.lc_collate}, provider ${server.locale_provider}) at ${code.commit}${code.dirty ? " (dirty)" : ""}`,
        `  creation ${record.creation.file} (sha256 ${record.creation.file_sha256})`,
        ...Object.entries(summary.categories).map(([c, m]) => `  ${c}: Recall@10 ${f(m.recall)}  MRR@10 ${f(m.mrr)}  非正解率@10 ${f(m.nonAnswerRate)}  (${m.questions} questions)`),
        `  誤提示率 ${f(summary.falsePresentationRate)} (${summary.falsePresentations.join(",") || "none"})`,
        `  structured unsatisfied: ${structuredUnsatisfied.join(",") || "none"}`,
        `  leakage: ${record.leakage.leaked_runs} of ${runs.length} runs (${points.map(p => `${p} ${leaks[p].leaked_runs}`).join(", ")})`,
        `  index lag since Command (judged, 60 s) ${changes.map(c => `${c.step} ${f(c.lag_since_command_ms)} ms (from refresh ${f(c.lag_ms)} ms, refresh ${f(c.refresh_ms)} ms, probe ${c.probe.attempts})`).join(", ")}`,
        `  直後点 ${changes.map(c => `${c.step} pass ${f(c.immediate_pass_ms)} ms, pending ${c.pending_runs.length}/${c.pending_runs.length + c.not_pending_runs.length}${c.any_stale ? `, stale ${c.stale.length}` : ""}`).join("; ")}`,
        `  latency p95 ${f(record.latency.p95_ms)} ms over ${latencies.length} runs (p50 ${f(record.latency.p50_ms)}, max ${f(record.latency.max_ms)})`,
        `  records: creation ${creation.record_counts.total}, fixed ${fixedCounts.total}, expanded ${expandedCounts.total} (filler ${record.record_counts.filler_records})`,
        `  rebuild equal: fixed ${record.comparisons.rebuild_vs_steady.equal}, expanded ${record.comparisons.expanded_rebuild_vs_incremental.equal}`,
        `  written ${fileURLToPath(file)}${invalid.length ? ` (INVALID: ${invalid.length} reasons)` : ""}`].join("\n"));
      if (invalid.length) throw new Error(`invalid run, recorded in ${fileURLToPath(file)}:\n${invalid.slice(0, 20).join("\n")}`);
    } finally { await pool.end(); }
  }, 3_600_000);
});
