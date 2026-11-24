// Seeder (#229 A03): executes scenario plans through the app's canonical Commands (/api/lp2/commands) on a running
// evaluation server, then checks with Query reads that what was seeded is what the reads return. No direct SQL.
// Signs in once per run (the login limiter admits 10 attempts a minute).

export const SEED_REPORT_SCHEMA = "lifepilot.eval.seed-report/v1";

/** A minimal same-origin HTTP session against the app. `fetchImpl` is replaceable for tests. */
export function session(origin, { fetchImpl = fetch } = {}) {
  let cookie = "";
  const call = async (method, path, body) => {
    const response = await fetchImpl(new URL(path, origin), { method, headers: { origin, ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, json, text, headers: response.headers };
  };
  return {
    async login(password) {
      const response = await call("POST", "/api/auth/login", { password });
      if (response.status !== 200) throw new Error(`login failed: HTTP ${response.status}`);
      const cookies = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie")].filter(Boolean);
      cookie = cookies.map(value => value.split(";")[0]).join("; ");
      if (!cookie) throw new Error("login returned no session cookie");
    },
    get: path => call("GET", path),
    post: (path, body) => call("POST", path, body),
  };
}

/** Reads a dot path ("a.b.0.c") from a value. */
export function pick(value, path) {
  return path.split(".").reduce((current, key) => (current === null || current === undefined ? undefined : current[key]), value);
}

/** Replaces {"$ref":"step.path"} values (payloads) and {step.path} segments (URL paths) with earlier answers. */
export function resolve(value, saved) {
  const lookup = reference => {
    const [step, ...rest] = reference.split(".");
    if (!(step in saved)) throw new Error(`unresolved reference ${reference}: step ${step} has no answer`);
    const found = rest.length ? pick(saved[step], rest.join(".")) : saved[step];
    if (found === undefined) throw new Error(`unresolved reference ${reference}: no such field in the answer of ${step}`);
    return found;
  };
  if (typeof value === "string") return value.replace(/\{(\w+(?:\.\w+)+)\}/g, (_, reference) => encodeURIComponent(String(lookup(reference))));
  if (Array.isArray(value)) return value.map(item => resolve(item, saved));
  if (value && typeof value === "object") {
    if (Object.keys(value).length === 1 && typeof value.$ref === "string") return lookup(value.$ref);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, saved)]));
  }
  return value;
}

const itemsOf = body => (Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : null);
const titleOf = item => item?.title ?? item?.name ?? null;
const MAX_PAGES = 50;

/** GET with cursor paging: every page of a list read is joined; a single object is returned as it is. */
async function readAll(http, path) {
  const first = await http.get(path);
  if (first.status !== 200) return { error: `HTTP ${first.status}: ${first.text.slice(0, 200)}` };
  if (!itemsOf(first.json)) return { body: first.json, items: null };
  const items = [...itemsOf(first.json)];
  let body = first.json, pages = 1;
  while (body?.next_cursor) {
    if (++pages > MAX_PAGES) return { error: `more than ${MAX_PAGES} pages` };
    const next = await http.get(`${path}&cursor=${encodeURIComponent(body.next_cursor)}`);
    if (next.status !== 200) return { error: `HTTP ${next.status} on page ${pages}: ${next.text.slice(0, 200)}` };
    body = next.json; items.push(...(itemsOf(body) ?? []));
  }
  return { body: first.json, items };
}

/** Evaluates one check against the read. Returns a list of failure messages (empty = passed). */
export function evaluateCheck(check, { body, items }) {
  const failures = [];
  let target = body;
  if (check.find) {
    target = (items ?? []).find(item => Object.entries(check.find).every(([key, value]) => pick(item, key) === value));
    if (!target) return [`no item matches ${JSON.stringify(check.find)}`];
  }
  if (check.count !== undefined) {
    if (!items) failures.push("expected a list read"); else if (items.length !== check.count) failures.push(`count ${items.length}, expected ${check.count}; titles: ${items.slice(0, 10).map(item => JSON.stringify(titleOf(item))).join(", ")}`);
  }
  for (const title of check.titles ?? []) if (!(items ?? []).some(item => titleOf(item) === title)) failures.push(`title missing: ${title.length > 40 ? `${title.slice(0, 40)}… (${title.length} chars)` : title}`);
  for (const [path, value] of Object.entries(check.equals ?? {})) { const actual = pick(target, path); if (actual !== value) failures.push(`${path} = ${JSON.stringify(actual)}, expected ${JSON.stringify(value)}`); }
  for (const [path, value] of Object.entries(check.excludes ?? {})) { const actual = pick(target, path); if (!Array.isArray(actual)) failures.push(`${path} is not a list`); else if (actual.includes(value)) failures.push(`${path} includes ${JSON.stringify(value)}`); }
  for (const [path, length] of Object.entries(check.length ?? {})) { const actual = pick(target, path); if (!Array.isArray(actual) || actual.length !== length) failures.push(`${path} has ${Array.isArray(actual) ? actual.length : "no"} items, expected ${length}`); }
  return failures;
}

async function runStep(http, step, saved) {
  if (step.type === "read") {
    const response = await http.get(resolve(step.path, saved));
    if (response.status !== 200) throw new Error(`read ${step.path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    return response.json;
  }
  if (step.type === "post") {
    const response = await http.post(step.path, resolve(step.body, saved));
    if (response.status !== 200) throw new Error(`post ${step.path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    return response.json;
  }
  const response = await http.post("/api/lp2/commands", { kind: step.kind, payload: resolve(step.payload, saved) });
  const expected = step.expect_status ?? 200;
  if (response.status !== expected) throw new Error(`${step.kind}: HTTP ${response.status}, expected ${expected}: ${response.text.slice(0, 300)}`);
  return response.json;
}

/** Order: fresh-database checks first (before anything is written), global settings last, the rest in catalog order. */
export function seedOrder(fixtures) {
  const rank = fixture => (fixture.requires.includes("fresh-database") ? 0 : fixture.requires.includes("global-settings") ? 2 : 1);
  return [...fixtures].sort((a, b) => rank(a) - rank(b));
}

/**
 * Seeds every fixture and runs its checks. A failed step stops that scenario (later steps depend on its answers) and its
 * checks are reported as not run; other scenarios continue. Returns the report; `ok` is false on any failure.
 */
export async function seedScenarios(http, fixtures, { log = () => {} } = {}) {
  const results = [];
  for (const fixture of seedOrder(fixtures)) {
    const result = { id: fixture.id, data_kind: fixture.data_kind, status: "passed", steps: { total: fixture.steps.length, sent: 0 }, duration_ms: 0, errors: [], checks: [] };
    results.push(result);
    if (fixture.status !== "ready") { result.status = fixture.status; result.errors.push(fixture.reason); log(`${fixture.id}: ${fixture.status} (${fixture.reason})`); continue; }
    const started = Date.now();
    const saved = {};
    let stopped = false;
    for (const step of fixture.steps) {
      try { saved[step.id] = await runStep(http, step, saved); result.steps.sent++; }
      catch (error) { stopped = true; result.status = "failed"; result.errors.push(`step ${step.id}: ${error.message}`); break; }
    }
    for (const check of fixture.checks) {
      if (stopped) { result.checks.push({ id: check.id, path: check.path, status: "not run" }); continue; }
      let path;
      try { path = resolve(check.path, saved); } catch (error) { result.checks.push({ id: check.id, path: check.path, status: "failed", failures: [error.message] }); result.status = "failed"; continue; }
      // A network error (server gone, connection reset) fails this check only; the report of every scenario is kept.
      const read = await readAll(http, path).catch(error => ({ error: `read failed: ${error.message}` }));
      const failures = read.error ? [read.error] : evaluateCheck(check, read);
      // On failure, the start of what was read, so a wrong expectation and a wrong seed can be told apart.
      const sample = failures.length && !read.error ? JSON.stringify(read.items ?? read.body).slice(0, 600) : undefined;
      result.checks.push({ id: check.id, path, status: failures.length ? "failed" : "passed", ...(failures.length ? { failures, sample } : {}), ...(read.items ? { items: read.items.length } : {}) });
      if (failures.length) result.status = "failed";
    }
    result.duration_ms = Date.now() - started;
    log(`${fixture.id}: ${result.status} (${result.steps.sent}/${result.steps.total} steps, ${result.checks.filter(check => check.status === "passed").length}/${result.checks.length} checks)`);
  }
  const count = status => results.filter(result => result.status === status).length;
  const series = Object.fromEntries(["synthetic", "semi-synthetic"].map(kind => [kind, { scenarios: results.filter(result => result.data_kind === kind).length, passed: results.filter(result => result.data_kind === kind && result.status === "passed").length }]));
  // A run that seeded nothing (every selected scenario unavailable) is not a pass.
  return { schema: SEED_REPORT_SCHEMA, ok: count("failed") === 0 && count("unavailable") < results.length, totals: { scenarios: results.length, passed: count("passed"), failed: count("failed"), unavailable: count("unavailable") }, series, scenarios: results };
}
