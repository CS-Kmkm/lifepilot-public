import { test, type Locator, type Page, type Request } from "@playwright/test";

export type Counts = { input_fields: number; choice_fields: number; confirmations: number; page_transitions: number; activations: string[]; elapsed_ms: number };

/** What one document reports: a typed field or a choice (by its element number in that document), or a pressed control. */
type Reported = { kind: "field" | "choice"; document: string; element: number } | { kind: "activation"; text: string } | { kind: "flush" };
type Recording = { fields: Set<string>; choices: Set<string>; activations: string[] };

const binding = "__lp2BurdenReport";
/** Per page: the recording that is open, if any. Events outside a measure() call are dropped. */
const pages = new WeakMap<Page, { active: Recording | null }>();

/**
 * Runs in every document of the page (as an init script for each new one, and once in the document shown when measuring
 * starts). It listens exactly as the earlier in-page measure() did, on the document in the bubbling phase, and sends each
 * event to the test process instead of keeping it in the document, so a full page load does not lose what was counted.
 */
function listen(name: string) {
  const scope = window as unknown as Record<string, unknown>;
  if (scope.__lp2BurdenListening) return;
  scope.__lp2BurdenListening = true;
  const report = (event: unknown) => { const send = scope[name] as ((value: unknown) => Promise<unknown>) | undefined; void send?.(event)?.catch(() => undefined); };
  const document_ = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const numbers = new WeakMap<Element, number>();
  let next = 0;
  const number = (element: Element) => { let value = numbers.get(element); if (value === undefined) { value = next++; numbers.set(element, value); } return value; };
  const input = (event: Event) => {
    const target = event.target;
    if (target instanceof HTMLSelectElement || target instanceof HTMLInputElement && ["radio", "checkbox"].includes(target.type)) report({ kind: "choice", document: document_, element: number(target) });
    else if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) report({ kind: "field", document: document_, element: number(target) });
  };
  const click = (event: Event) => { const target = event.target instanceof Element ? event.target.closest("button,a,summary") : null; if (target) report({ kind: "activation", text: (target.textContent ?? "").trim() }); };
  document.addEventListener("input", input); document.addEventListener("change", input); document.addEventListener("click", click);
}

/** Exposes the reporting binding and the listener once per page, then waits until every earlier report has arrived. */
async function settle(page: Page) {
  if (!pages.has(page)) {
    const state = { active: null as Recording | null };
    pages.set(page, state);
    await page.exposeBinding(binding, (_source, event: Reported) => {
      const recording = state.active;
      if (!recording || event.kind === "flush") return;
      if (event.kind === "activation") recording.activations.push(event.text);
      else (event.kind === "field" ? recording.fields : recording.choices).add(`${event.document}:${event.element}`);
    });
    await page.addInitScript(listen, binding);
  }
  // Reports travel in order, so a round trip through the same binding means every earlier one was recorded. A document
  // still loading has no context to evaluate in yet; its listener is installed by the init script, so retry once it is ready.
  for (let attempt = 0; ; attempt++) {
    try {
      await page.evaluate(listen, binding);
      await page.evaluate(async name => { await (window as unknown as Record<string, (value: unknown) => Promise<unknown>>)[name]({ kind: "flush" }); }, binding);
      return pages.get(page)!;
    }
    catch (error) { if (attempt >= 3 || !/context was destroyed|navigation/i.test(String(error))) throw error; await page.waitForLoadState("domcontentloaded"); }
  }
}

/**
 * Count real input/change events, final Command submissions and actual top-level URL changes, from the screen shown when
 * measuring starts until `action` returns, also across page loads and client-side navigations in between.
 * - input_fields: distinct input/textarea elements (other than radio/checkbox) that received an input or change event;
 *   choosing a file is one. choice_fields: distinct select, radio and checkbox elements that changed.
 * - activations: the trimmed text of each pressed button, link or summary (a pointer click, or Enter dispatched as a click).
 * - confirmations: browser POSTs to /api/lp2/commands whose kind is one of `kinds`.
 * - page_transitions: changes of the top-level URL seen on framenavigated (a query change counts; a reload of the same URL does not).
 * An element is distinct within its document; the same field on a newly loaded document is a new element.
 * Timings describe automated Chromium on synthetic local data, not human completion speed.
 */
export async function measure(page: Page, name: string, kinds: string[], action: () => Promise<void>): Promise<Counts> {
  const state = await settle(page);
  const recording: Recording = { fields: new Set(), choices: new Set(), activations: [] };
  state.active = recording;
  let confirmations = 0, transitions = 0, previous = page.url();
  const request = (request: Request) => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/lp2/commands" && kinds.includes(request.postDataJSON()?.kind)) confirmations++; };
  const navigation = () => { if (page.url() !== previous) { transitions++; previous = page.url(); } };
  page.on("request", request); page.on("framenavigated", navigation);
  const start = Date.now();
  try {
    await action();
    await settle(page);
    const counts = { input_fields: recording.fields.size, choice_fields: recording.choices.size, activations: recording.activations, confirmations, page_transitions: transitions, elapsed_ms: Date.now() - start };
    await test.info().attach(name, { body: JSON.stringify({ ...counts, timing_basis: "automated local Chromium; not a human timing study" }, null, 2), contentType: "application/json" });
    return counts;
  } finally { state.active = null; page.off("request", request); page.off("framenavigated", navigation); }
}

export async function activate(target: Locator, keyboard: boolean) { if (keyboard) { await target.focus(); await target.press("Enter"); } else await target.click(); }

export type Density = { visible_hints: number; visible_chars: number; first_view_controls: number; first_view_controls_all: number };

/**
 * The text of every `.lp2-hint` that density() counts as shown, in document order, whitespace collapsed. Evidence for
 * which hints remain (#230 B03); it does not change any density() value.
 */
export async function visibleHintTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll(".lp2-hint")].filter(element => {
    const box = element.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0) || getComputedStyle(element).visibility !== "visible") return false;
    for (let closed = element.parentElement?.closest("details:not([open])"); closed; closed = closed.parentElement?.closest("details:not([open])")) {
      const summary = closed.querySelector(":scope > summary");
      if (!summary || !summary.contains(element)) return false;
    }
    return true;
  }).map(element => (element as HTMLElement).innerText.replace(/\s+/g, " ").trim()));
}

/**
 * Information volume of the page as shown now (#210; rules fixed in docs/refactoring/operation-baseline-20261113.md).
 * Call it after the page has finished loading its data. It scrolls to the top first.
 * - visible_hints: `.lp2-hint` elements anywhere on the page (not only in the viewport) that are shown.
 * - visible_chars: the length of the one `main` element's innerText with every whitespace character removed.
 * - first_view_controls: shown interactive elements inside `main` whose box intersects the viewport at scroll 0.
 * - first_view_controls_all: the same over the whole document, including the menu and the shell.
 * "Shown" follows Playwright visibility: a non-empty bounding box and computed visibility "visible" (opacity and
 * clipping are not considered), and not inside a closed `<details>` other than in its own summary.
 * Interactive elements: a[href], button, input other than type=hidden, select, textarea, summary, [role=button],
 * [role=tab], [role=link]. Disabled controls count; each element counts once.
 */
export async function density(page: Page): Promise<Density> {
  await page.evaluate(() => window.scrollTo(0, 0));
  return page.evaluate(() => {
    const shown = (element: Element) => {
      const box = element.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0) || getComputedStyle(element).visibility !== "visible") return false;
      for (let closed = element.parentElement?.closest("details:not([open])"); closed; closed = closed.parentElement?.closest("details:not([open])")) {
        const summary = closed.querySelector(":scope > summary");
        if (!summary || !summary.contains(element)) return false;
      }
      return true;
    };
    const mains = document.querySelectorAll("main");
    if (mains.length !== 1) throw new Error(`expected one main element, found ${mains.length}`);
    const main = mains[0];
    const firstView = (element: Element) => {
      const box = element.getBoundingClientRect();
      return box.bottom > 0 && box.right > 0 && box.top < window.innerHeight && box.left < window.innerWidth;
    };
    const controls = [...document.querySelectorAll('a[href], button, input:not([type="hidden" i]), select, textarea, summary, [role="button"], [role="tab"], [role="link"]')]
      .filter(element => shown(element) && firstView(element));
    return {
      visible_hints: [...document.querySelectorAll(".lp2-hint")].filter(shown).length,
      visible_chars: main.innerText.replace(/\s/g, "").length,
      first_view_controls: controls.filter(element => main.contains(element)).length,
      first_view_controls_all: controls.length,
    };
  });
}
