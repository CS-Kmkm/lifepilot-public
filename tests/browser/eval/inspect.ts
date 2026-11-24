// Measurements of one capture (#229 A04): layout (overflow, occlusion, target size), axe, Performance API lab values,
// screenshot hash and pixel difference against an earlier run. Nothing here changes the page except scrolling.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type BrowserContext, type Page } from "@playwright/test";

export const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** Collects LCP, CLS and the longest Event Timing entry of each document (init script, before the page's own code). */
export async function observePerformance(context: BrowserContext) {
  await context.addInitScript(() => {
    // cls: the largest session window of layout shifts (gap < 1 s, window <= 5 s), as CLS is defined.
    const state = { lcp: null as number | null, cls: 0, max_event_ms: 0, events: 0, window_value: 0, window_start: 0, last: 0 };
    (window as unknown as { __lp2Perf: typeof state }).__lp2Perf = state;
    try {
      new PerformanceObserver(list => { for (const entry of list.getEntries()) state.lcp = entry.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver(list => {
        for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
          if (entry.hadRecentInput) continue;
          if (state.window_value && entry.startTime - state.last < 1000 && entry.startTime - state.window_start < 5000) state.window_value += entry.value;
          else { state.window_value = entry.value; state.window_start = entry.startTime; }
          state.last = entry.startTime;
          state.cls = Math.max(state.cls, state.window_value);
        }
      }).observe({ type: "layout-shift", buffered: true });
      new PerformanceObserver(list => { for (const entry of list.getEntries()) { state.events++; state.max_event_ms = Math.max(state.max_event_ms, entry.duration); } }).observe({ type: "event", buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
    } catch { /* an entry type the browser lacks stays null/0 */ }
  });
}

/** Lab values of the current document. INP is a field metric: max_event_ms is labelled as a lab proxy only. */
export async function performance(page: Page) {
  return page.evaluate(() => {
    const navigation = window.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const state = (window as unknown as { __lp2Perf?: { lcp: number | null; cls: number; max_event_ms: number; events: number } }).__lp2Perf;
    const round = (value: number | null | undefined) => (value === null || value === undefined ? null : Math.round(value));
    return {
      basis: "lab: automated local Chromium on synthetic data, production build on loopback",
      ttfb_ms: round(navigation?.responseStart), dom_content_loaded_ms: round(navigation?.domContentLoadedEventEnd), load_ms: round(navigation?.loadEventEnd),
      lcp_ms: round(state?.lcp), cls: state ? Math.round(state.cls * 1000) / 1000 : null, cls_note: "largest session window of layout shifts up to this point of the lab run",
      inp_proxy_ms: state && state.events ? round(state.max_event_ms) : null, inp_proxy_note: "longest Event Timing entry >= 16 ms in this document; a lab proxy, not field INP",
    };
  });
}

/** Waits until the screen's own data is shown: main visible and no progress text left (same rule as the #210 spec). */
export async function settled(page: Page, timeout = 30_000) {
  await expect(page.locator("main")).toBeVisible({ timeout });
  await expect(page.locator("main").getByText(/(います|中)…/)).toHaveCount(0, { timeout });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

type Example = { selector: string; text: string; box: [number, number, number, number] };

/**
 * Layout checks in the page as shown:
 * - overflow: page horizontal overflow (scrollWidth - clientWidth) and elements that extend past the viewport and are not
 *   inside an overflow-x auto/scroll/hidden/clip container (intended internal scrolling is excluded).
 * - occlusion: shown interactive elements whose centre hit-test lands on a fixed or sticky layer (navigation, dialog) that
 *   does not contain them. Candidates come from the view at the top and at the bottom of the page; each is then scrolled to
 *   the middle of the viewport and tested again, so only controls that no scroll position uncovers are counted (an
 *   element merely scrolled under a sticky header is not).
 * - small targets: shown interactive elements smaller than 24 x 24 CSS px (WCAG 2.2 SC 2.5.8), with the exceptions of the
 *   criterion that can be checked from the layout: inline elements, a control whose own label is at least 24 x 24
 *   (equivalent target), and spacing (a 24 px circle on its centre intersects no other target's box). The raw count is kept.
 * - alerts: shown [role=alert] elements.
 */
export async function layout(page: Page) {
  return page.evaluate(async () => {
    const interactive = 'a[href], button, input:not([type="hidden" i]), select, textarea, summary, [role="button"], [role="tab"], [role="link"]';
    const selector = (element: Element) => {
      const id = element.id ? `#${element.id}` : "";
      const classes = [...element.classList].slice(0, 2).map(name => `.${name}`).join("");
      return `${element.tagName.toLowerCase()}${id}${classes}`;
    };
    const example = (element: Element): { selector: string; text: string; box: [number, number, number, number] } => {
      const box = element.getBoundingClientRect();
      return { selector: selector(element), text: ((element as HTMLElement).innerText ?? element.textContent ?? "").trim().slice(0, 40), box: [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)] };
    };
    // Shown: a box, visible, rendered (checkVisibility: not display:none / content-visibility:hidden), and not inside a
    // closed <details> other than in its own summary (Chromium still reports boxes for closed details content).
    const shown = (element: Element) => {
      const box = element.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0) || getComputedStyle(element).visibility !== "visible") return false;
      if (!element.checkVisibility({ contentVisibilityAuto: true, opacityProperty: false, visibilityProperty: true })) return false;
      for (let closed = element.parentElement?.closest("details:not([open])"); closed; closed = closed.parentElement?.closest("details:not([open])")) {
        const summary = closed.querySelector(":scope > summary");
        if (!summary || !summary.contains(element)) return false;
      }
      return true;
    };
    // The nearest ancestor that cuts horizontal overflow: "scroll" when it scrolls horizontally (overflow-x auto/scroll and
    // wider content: intended inner scrolling, excluded), "clip" when it hides it (overflow-x hidden/clip: reported apart).
    const container = (element: Element): "scroll" | "clip" | null => {
      for (let parent = element.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
        const overflow = getComputedStyle(parent).overflowX;
        if ((overflow === "auto" || overflow === "scroll") && parent.scrollWidth > parent.clientWidth) return "scroll";
        if (overflow === "hidden" || overflow === "clip") return "clip";
      }
      return null;
    };
    const width = document.documentElement.clientWidth;
    const outside = [...document.body.querySelectorAll("*")].filter(element => {
      if (!shown(element)) return false;
      const box = element.getBoundingClientRect();
      return box.right > width + 1 || box.left < -1;
    });
    const overflowing = outside.filter(element => container(element) === null);
    const clippedOut = outside.filter(element => container(element) === "clip");
    // Only the outermost offenders: a child of an overflowing element adds nothing.
    const outermost = overflowing.filter(element => !overflowing.some(other => other !== element && other.contains(element)));
    const layer = (element: Element | null) => { for (let node = element; node && node !== document.documentElement; node = node.parentElement) { const position = getComputedStyle(node).position; if (position === "fixed" || position === "sticky") return node; } return null; };
    const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(null)));
    const coveredBy = (element: Element) => {
      const box = element.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
      const hit = document.elementFromPoint(x, y);
      if (!hit || element.contains(hit) || hit.contains(element)) return null;
      const cover = layer(hit);
      return cover && !cover.contains(element) ? cover : null;
    };
    const candidates = new Set<Element>();
    const scan = () => { for (const element of document.querySelectorAll(interactive)) if (shown(element) && coveredBy(element)) candidates.add(element); };
    window.scrollTo(0, 0); await frame(); scan();
    window.scrollTo(0, document.documentElement.scrollHeight); await frame(); scan();
    const occluded = new Map<Element, Element>();
    for (const element of candidates) {
      element.scrollIntoView({ block: "center", inline: "center" }); await frame();
      const cover = coveredBy(element);
      if (cover) occluded.set(element, cover);
    }
    window.scrollTo(0, 0); await frame();
    const targets = [...document.querySelectorAll(interactive)].filter(shown);
    const undersized = (box: DOMRect) => box.width < 24 || box.height < 24;
    const raw = targets.filter(element => undersized(element.getBoundingClientRect()));
    // Inline exception: an inline target inside a sentence (its block has text besides the target's own).
    const inSentence = (element: Element) => getComputedStyle(element).display === "inline" && ((element.parentElement?.textContent ?? "").trim().length > (element.textContent ?? "").trim().length);
    const labelled = (element: Element) => [...((element as HTMLInputElement).labels ?? [])].some(label => { const box = label.getBoundingClientRect(); return box.width >= 24 && box.height >= 24; });
    // Spacing exception: a 24 px circle on the target's centre intersects no other target, nor the circle of another
    // undersized target (centres at least 24 px apart).
    const spaced = (element: Element) => {
      const box = element.getBoundingClientRect(), cx = box.left + box.width / 2, cy = box.top + box.height / 2;
      return targets.every(other => {
        if (other === element || other.contains(element) || element.contains(other)) return true;
        const o = other.getBoundingClientRect();
        const dx = Math.max(o.left - cx, 0, cx - o.right), dy = Math.max(o.top - cy, 0, cy - o.bottom);
        if (dx * dx + dy * dy < 12 * 12) return false;
        if (undersized(o)) { const ox = o.left + o.width / 2 - cx, oy = o.top + o.height / 2 - cy; if (ox * ox + oy * oy < 24 * 24) return false; }
        return true;
      });
    };
    const small = raw.filter(element => !inSentence(element) && !labelled(element) && !spaced(element));
    const alerts = [...document.querySelectorAll("[role=alert]")].filter(shown);
    return {
      page_overflow_px: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      overflow_elements: outermost.length, overflow_examples: outermost.slice(0, 5).map(example) as Example[],
      clipped_elements: clippedOut.length, clipped_examples: clippedOut.slice(0, 5).map(example) as Example[],
      occluded_controls: occluded.size, occluded_examples: [...occluded].slice(0, 5).map(([element, cover]) => ({ ...example(element), by: selector(cover) })),
      small_targets: small.length, small_targets_raw: raw.length, small_target_examples: small.slice(0, 5).map(example) as Example[],
      alerts: alerts.length, alert_texts: alerts.slice(0, 3).map(element => ((element as HTMLElement).innerText ?? "").trim().slice(0, 80)),
      document_height: document.documentElement.scrollHeight,
    };
  });
}

/** axe-core with the WCAG 2.x A/AA tags; counts by impact and the rules that fired (with node counts). */
export async function accessibility(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const byImpact: Record<string, number> = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const violation of result.violations) byImpact[violation.impact ?? "minor"] = (byImpact[violation.impact ?? "minor"] ?? 0) + 1;
  return {
    engine: `axe-core ${result.testEngine.version}`, tags: AXE_TAGS, violations: result.violations.length, by_impact: byImpact,
    rules: result.violations.map(violation => ({ id: violation.id, impact: violation.impact ?? null, nodes: violation.nodes.length, example: violation.nodes[0]?.target.join(" ") ?? null })),
    incomplete: result.incomplete.length,
  };
}

/**
 * Full-page screenshot under <run dir>/captures/<name>.png with its sha256. When a compare directory holds the same name
 * (same route, state and viewport of an earlier run), the share of differing pixels is computed in the browser (canvas),
 * so no image library is needed. Images of different size are reported as such, not compared.
 */
export async function screenshot(page: Page, name: string) {
  const runDir = process.env.LIFEPILOT_EVAL_RUN_DIR ?? ".ai/test-results/browser-eval";
  const path = join(runDir, "captures", `${name}.png`);
  mkdirSync(dirname(path), { recursive: true });
  const image = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
  writeFileSync(path, image);
  const sha256 = createHash("sha256").update(image).digest("hex");
  const compareDir = process.env.LIFEPILOT_EVAL_COMPARE_DIR;
  let diff: { compared_with: string; same_bytes: boolean; size_mismatch: boolean; changed_ratio: number | null } | null = null;
  const earlierPath = compareDir ? join(compareDir, `${name}.png`) : null;
  if (earlierPath && existsSync(earlierPath)) {
    const earlier = readFileSync(earlierPath);
    if (earlier.equals(image)) diff = { compared_with: earlierPath, same_bytes: true, size_mismatch: false, changed_ratio: 0 };
    else {
      const result = await page.evaluate(async ([a, b]) => {
        const load = (data: string) => new Promise<HTMLImageElement>((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = `data:image/png;base64,${data}`; });
        const [first, second] = await Promise.all([load(a), load(b)]);
        if (first.width !== second.width || first.height !== second.height) return { size_mismatch: true, changed_ratio: null };
        const pixels = (img: HTMLImageElement) => { const canvas = new OffscreenCanvas(img.width, img.height); const context = canvas.getContext("2d")!; context.drawImage(img, 0, 0); return context.getImageData(0, 0, img.width, img.height).data; };
        const [x, y] = [pixels(first), pixels(second)];
        let changed = 0;
        for (let i = 0; i < x.length; i += 4) if (Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]) > 30) changed++;
        return { size_mismatch: false, changed_ratio: Math.round((changed / (x.length / 4)) * 1e6) / 1e6 };
      }, [earlier.toString("base64"), image.toString("base64")] as const);
      diff = { compared_with: earlierPath, same_bytes: false, ...result };
    }
  }
  return { file: path, sha256, diff };
}
