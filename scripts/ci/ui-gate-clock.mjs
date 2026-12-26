// The clock of the PR UI gate's server (#266 A1), loaded with `node --import` by playwright.ci.config.ts and by nothing
// else. The gate's screens show the synthetic day 2105-04-01 and the browser is fixed to its noon, but what has elapsed
// (the estimated actuals of the day close) is decided by the server: on the real clock that day never has begun.
// `Date` starts at UI_GATE_NOW when the process starts and runs on at the real speed, so sessions, the login limiter and
// timeouts work as usual. Dates given explicitly are untouched, and so is the database's own now().
export const UI_GATE_NOW = '2105-04-01T12:00:00+09:00';

/** A Date whose current time is `start` now and runs on at the real speed. Everything else is the given Date's. */
export function shiftedDate(start, RealDate = Date) {
  const offset = RealDate.parse(start) - RealDate.now();
  if (!Number.isFinite(offset)) throw new Error(`not a time: ${start}`);
  const now = () => RealDate.now() + offset;
  const Shifted = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget === Shifted ? target : newTarget),
    apply: () => new RealDate(now()).toString(),
    get: (target, key, receiver) => (key === 'now' ? now : Reflect.get(target, key, receiver)),
  });
  return Shifted;
}

// Loaded as a module by the tests; as the server's preload it must be asked for by name.
if (process.env.LIFEPILOT_UI_GATE_CLOCK === '1') globalThis.Date = shiftedDate(UI_GATE_NOW);
