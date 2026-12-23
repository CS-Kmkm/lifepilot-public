// Measurements of one capture (#229 A04): layout (overflow, occlusion, target size), axe, Performance API lab values,
// screenshot hash and pixel difference against an earlier run. Nothing here changes the page except scrolling.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { ControlSample } from "../../../scripts/eval/contrast.mjs";

export const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** Collects LCP, CLS and the longest Event Timing entry of each document (init script, before the page's own code). */
export async function observePerformance(context: BrowserContext) {
  await context.addInitScript(() => {
    // cls: the largest session window of layout shifts (gap < 1 s, window <= 5 s), as CLS is defined.
    // #231 B11: long tasks (count, total blocking time over 50 ms each) and long animation frames (LoAF, Chromium 123+).
    const state = { lcp: null as number | null, cls: 0, max_event_ms: 0, events: 0, window_value: 0, window_start: 0, last: 0,
      long_tasks: null as number | null, total_blocking_ms: null as number | null, long_frames: null as number | null, max_frame_blocking_ms: null as number | null,
      // Navigation and API-read timings through observers too: a page clock (Playwright's clock, used by the CI UI gate)
      // replaces window.performance, and its getEntriesByType then returns nothing.
      navigation: null as { responseStart: number; domContentLoadedEventEnd: number; loadEventEnd: number } | null, api_reads: [] as number[] };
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
    // Each observer on its own: a browser without one of these entry types reports null for it (unmeasured, not 0).
    try {
      new PerformanceObserver(list => { for (const entry of list.getEntries() as PerformanceNavigationTiming[]) state.navigation = { responseStart: entry.responseStart, domContentLoadedEventEnd: entry.domContentLoadedEventEnd, loadEventEnd: entry.loadEventEnd }; }).observe({ type: "navigation", buffered: true });
      new PerformanceObserver(list => {
        for (const entry of list.getEntries() as PerformanceResourceTiming[]) if (["fetch", "xmlhttprequest"].includes(entry.initiatorType) && /\/api\/lp2\//.test(new URL(entry.name, location.href).pathname)) state.api_reads.push(entry.duration);
      }).observe({ type: "resource", buffered: true });
    } catch { /* unsupported: the values stay null */ }
    if (PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
      state.long_tasks = 0; state.total_blocking_ms = 0;
      new PerformanceObserver(list => { for (const entry of list.getEntries()) { state.long_tasks! += 1; state.total_blocking_ms! += Math.max(0, entry.duration - 50); } }).observe({ type: "longtask", buffered: true });
    }
    if (PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) {
      state.long_frames = 0; state.max_frame_blocking_ms = 0;
      new PerformanceObserver(list => {
        for (const entry of list.getEntries() as (PerformanceEntry & { blockingDuration?: number })[]) { state.long_frames! += 1; state.max_frame_blocking_ms = Math.max(state.max_frame_blocking_ms!, entry.blockingDuration ?? 0); }
      }).observe({ type: "long-animation-frame", buffered: true });
    }
  });
}

/** Lab values of the current document. INP is a field metric: max_event_ms is labelled as a lab proxy only. */
export async function performance(page: Page) {
  return page.evaluate(() => {
    type Observed = { lcp: number | null; cls: number; max_event_ms: number; events: number; long_tasks: number | null; total_blocking_ms: number | null; long_frames: number | null; max_frame_blocking_ms: number | null;
      navigation: { responseStart: number; domContentLoadedEventEnd: number; loadEventEnd: number } | null; api_reads: number[] };
    const state = (window as unknown as { __lp2Perf?: Observed }).__lp2Perf;
    const navigation = state?.navigation ?? (window.performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined);
    const round = (value: number | null | undefined) => (value === null || value === undefined ? null : Math.round(value));
    // API reads of the screen (Resource Timing of /api/lp2/* fetches, observed from the start): how many, the slowest, the sum.
    const reads = (state?.api_reads ?? []).map(duration => ({ duration }));
    return {
      basis: "lab: automated local Chromium on synthetic data, production build on loopback",
      ttfb_ms: round(navigation?.responseStart), dom_content_loaded_ms: round(navigation?.domContentLoadedEventEnd), load_ms: round(navigation?.loadEventEnd),
      lcp_ms: round(state?.lcp), cls: state ? Math.round(state.cls * 1000) / 1000 : null, cls_note: "largest session window of layout shifts up to this point of the lab run",
      inp_proxy_ms: state && state.events ? round(state.max_event_ms) : null, inp_proxy_note: "longest Event Timing entry >= 16 ms in this document; a lab proxy, not field INP",
      long_tasks: state?.long_tasks ?? null, total_blocking_ms: round(state?.total_blocking_ms), long_frames: state?.long_frames ?? null, max_frame_blocking_ms: round(state?.max_frame_blocking_ms),
      dom_nodes: document.getElementsByTagName("*").length,
      api_reads: reads.length, api_read_max_ms: reads.length ? round(Math.max(...reads.map(entry => entry.duration))) : null, api_read_total_ms: reads.length ? round(reads.reduce((sum, entry) => sum + entry.duration, 0)) : null,
      blocking_note: "long tasks > 50 ms (total_blocking_ms sums the part over 50 ms) and long animation frames (blocking duration) up to this point of the lab run; null = entry type not supported",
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
 * (same route, state and viewport of an earlier run, or the committed CI baseline), the share of differing pixels is
 * computed in a blank page of the same browser (canvas; no image library, and no page CSP in the way). Images of
 * different size are reported as such, not compared. A changed image also gets <run dir>/diffs/<name>.png: the new image
 * dimmed, with the changed pixels in red. Options override LIFEPILOT_EVAL_RUN_DIR / LIFEPILOT_EVAL_COMPARE_DIR; `mask`
 * covers volatile regions (Playwright's mask) in both the image and the comparison.
 */
export async function screenshot(page: Page, name: string, options: { runDir?: string; compareDir?: string | null; mask?: Locator[] } = {}) {
  const runDir = options.runDir ?? process.env.LIFEPILOT_EVAL_RUN_DIR ?? ".ai/test-results/browser-eval";
  const path = join(runDir, "captures", `${name}.png`);
  mkdirSync(dirname(path), { recursive: true });
  const image = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide", ...(options.mask?.length ? { mask: options.mask } : {}) });
  writeFileSync(path, image);
  const sha256 = createHash("sha256").update(image).digest("hex");
  const compareDir = options.compareDir === undefined ? process.env.LIFEPILOT_EVAL_COMPARE_DIR : options.compareDir;
  let diff: { compared_with: string; same_bytes: boolean; size_mismatch: boolean; changed_ratio: number | null; diff_file?: string | null } | null = null;
  const earlierPath = compareDir ? join(compareDir, `${name}.png`) : null;
  if (earlierPath && existsSync(earlierPath)) {
    const earlier = readFileSync(earlierPath);
    if (earlier.equals(image)) diff = { compared_with: earlierPath, same_bytes: true, size_mismatch: false, changed_ratio: 0 };
    else {
      const scratch = await page.context().newPage();
      try {
        const result = await scratch.evaluate(async ([a, b]) => {
          const load = (data: string) => new Promise<HTMLImageElement>((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = `data:image/png;base64,${data}`; });
          const [first, second] = await Promise.all([load(a), load(b)]);
          if (first.width !== second.width || first.height !== second.height) return { size_mismatch: true, changed_ratio: null, png: null };
          const pixels = (img: HTMLImageElement) => { const canvas = new OffscreenCanvas(img.width, img.height); const context = canvas.getContext("2d")!; context.drawImage(img, 0, 0); return context.getImageData(0, 0, img.width, img.height); };
          const [x, y] = [pixels(first).data, pixels(second)];
          const out = y.data;
          let changed = 0;
          for (let i = 0; i < x.length; i += 4) {
            const hit = Math.abs(x[i] - out[i]) + Math.abs(x[i + 1] - out[i + 1]) + Math.abs(x[i + 2] - out[i + 2]) > 30;
            if (hit) { changed++; out[i] = 255; out[i + 1] = 0; out[i + 2] = 0; out[i + 3] = 255; }
            else { out[i] = 255 - (255 - out[i]) * 0.25; out[i + 1] = 255 - (255 - out[i + 1]) * 0.25; out[i + 2] = 255 - (255 - out[i + 2]) * 0.25; }
          }
          let png: string | null = null;
          if (changed) {
            const canvas = new OffscreenCanvas(second.width, second.height);
            canvas.getContext("2d")!.putImageData(y, 0, 0);
            const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
            let binary = "";
            for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            png = btoa(binary);
          }
          return { size_mismatch: false, changed_ratio: Math.round((changed / (x.length / 4)) * 1e6) / 1e6, png };
        }, [earlier.toString("base64"), image.toString("base64")] as const);
        let diffFile: string | null = null;
        if (result.png) { diffFile = join(runDir, "diffs", `${name}.png`); mkdirSync(dirname(diffFile), { recursive: true }); writeFileSync(diffFile, Buffer.from(result.png, "base64")); }
        diff = { compared_with: earlierPath, same_bytes: false, size_mismatch: result.size_mismatch, changed_ratio: result.changed_ratio, diff_file: diffFile };
      } finally { await scratch.close(); }
    }
  }
  return { file: path, sha256, diff };
}

/**
 * Text size of the shown text (#240): `textSizes(page, "before")` remembers the computed font size of every shown element
 * that holds text of its own; `textSizes(page, "after")` compares the same elements after the enlargement was applied.
 * Returns the root font size, the median ratio and the shares of elements that grew at least 1.9x and that did not grow
 * (< 1.05x), so a page whose text keeps fixed px sizes shows as not following the setting.
 */
export async function textSizes(page: Page, phase: "before" | "after") {
  return page.evaluate(phase => {
    const scope = window as unknown as { __lp2TextSizes?: Map<Element, number>; __lp2RootBefore?: number };
    const own = (element: Element) => [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "");
    const shown = (element: Element) => { const box = element.getBoundingClientRect(); return box.width > 2 && box.height > 2 && element.checkVisibility({ visibilityProperty: true }); };
    const size = (element: Element) => Number.parseFloat(getComputedStyle(element).fontSize);
    const root = size(document.documentElement);
    if (phase === "before") {
      scope.__lp2TextSizes = new Map([...document.body.querySelectorAll("*")].filter(element => own(element) && shown(element)).map(element => [element, size(element)]));
      scope.__lp2RootBefore = root;
      return { root_px_before: root, root_px_after: null, elements: scope.__lp2TextSizes.size, median_ratio: null, scaled_share: null, unchanged_share: null };
    }
    const ratios = [...(scope.__lp2TextSizes ?? new Map<Element, number>()).entries()].filter(([element]) => element.isConnected).map(([element, before]) => size(element) / before).sort((x, y) => x - y);
    const median = ratios.length ? ratios[Math.floor(ratios.length / 2)] : null;
    const share = (test: (ratio: number) => boolean) => (ratios.length ? Math.round((ratios.filter(test).length / ratios.length) * 1000) / 1000 : null);
    return { root_px_before: scope.__lp2RootBefore ?? null, root_px_after: root, elements: ratios.length, median_ratio: median === null ? null : Math.round(median * 100) / 100,
      scaled_share: share(ratio => ratio >= 1.9), unchanged_share: share(ratio => ratio < 1.05) };
  }, phase);
}

/**
 * Clipped text (#240, text enlargement): shown elements with text whose own overflow is hidden/clip (or a line clamp) and
 * whose content is larger than their box by more than 2 px on a clipped axis: text that is cut or ellipsised. Form
 * controls (their text scrolls) and visually hidden boxes (2 px or less) are left out. Only the innermost clipping
 * element of nested ones is counted.
 */
export async function textClipping(page: Page) {
  return page.evaluate(() => {
    const hides = (value: string) => value === "hidden" || value === "clip";
    const found: { element: Element; axis: string; ellipsis: boolean }[] = [];
    for (const element of document.body.querySelectorAll("*")) {
      if (element.matches("input, select, textarea, option, svg, svg *, img, video, canvas, iframe")) continue;
      const box = element.getBoundingClientRect();
      if (!(box.width > 2 && box.height > 2) || !element.checkVisibility({ visibilityProperty: true })) continue;
      const style = getComputedStyle(element);
      const clamp = style.getPropertyValue("-webkit-line-clamp");
      const x = hides(style.overflowX) && element.scrollWidth > element.clientWidth + 2;
      const y = (hides(style.overflowY) || (clamp !== "" && clamp !== "none")) && element.scrollHeight > element.clientHeight + 2;
      if (!(x || y) || !((element as HTMLElement).innerText ?? "").trim()) continue;
      found.push({ element, axis: x && y ? "both" : x ? "x" : "y", ellipsis: style.textOverflow === "ellipsis" });
    }
    const innermost = found.filter(item => !found.some(other => other !== item && item.element.contains(other.element)));
    const selector = (element: Element) => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${[...element.classList].slice(0, 2).map(name => `.${name}`).join("")}`;
    return {
      clipped_text: innermost.length,
      clipped_text_examples: innermost.slice(0, 5).map(({ element, axis, ellipsis }) => { const box = element.getBoundingClientRect(); return { selector: selector(element), text: ((element as HTMLElement).innerText ?? "").trim().slice(0, 40), axis, ellipsis, box: [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)] }; }),
      method: "own overflow hidden/clip or line clamp, content larger than the box by > 2 px; innermost element only",
    };
  });
}

/**
 * Raw samples for the non-text contrast check (#240, WCAG 1.4.11; ratios are computed by scripts/eval/contrast.mjs).
 * Controls: shown, enabled inputs (not hidden), selects, textareas, buttons, [role=button|tab|checkbox|switch], summaries,
 * and links (a link without border or fill is a text link and only its focus indicator is measured). For each: the
 * control's own background and borders, the background layers around it (ancestors nearest first, until an opaque one,
 * with whether a background image/gradient is in the way), and, after focusing it with focus-visible, the outline and
 * box-shadow of the control, its wrapping label and its parent, focused and unfocused. A Tab press first puts the page in
 * keyboard modality. Scrolls back to the top at the end.
 * - has_text: visible text only (innerText; the value of an input button). aria-label is kept apart (aria_label), so an
 *   icon-only control is not treated as identified by text.
 * - Labels that wrap a native radio/checkbox (chips, segmented choices) are sampled as kind "choice" in the state shown
 *   (checked or not); their input is sampled too (native drawing, focus indicator on the label).
 * - offscreen: the box lies outside the page (a skip link before it is focused).
 * - A control out of the flow (absolute/fixed/sticky on it or between it and the first opaque ancestor) gets the colours
 *   painted just outside its box (document.elementsFromPoint after scrolling it into view), basis "painted"; when no
 *   point outside the box is in the viewport, the ancestors (basis "ancestors", positioned true).
 */
export async function controlSamples(page: Page): Promise<ControlSample[]> {
  await page.keyboard.press("Tab");
  return page.evaluate(() => {
    const controls = 'input:not([type="hidden" i]), select, textarea, button, a[href], summary, [role="button"], [role="tab"], [role="checkbox"], [role="switch"]';
    const choices = 'label:has(> input[type="radio"]), label:has(> input[type="checkbox"])';
    // The Tab press above focused the first control (the skip link, which then moves into the page): unfocus it so every
    // control is sampled in its resting place and an offscreen skip link is seen as offscreen.
    (document.activeElement as HTMLElement | null)?.blur?.();
    const shown = (element: Element) => {
      const box = element.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0) || !element.checkVisibility({ visibilityProperty: true })) return false;
      for (let closed = element.parentElement?.closest("details:not([open])"); closed; closed = closed.parentElement?.closest("details:not([open])")) {
        const summary = closed.querySelector(":scope > summary");
        if (!summary || !summary.contains(element)) return false;
      }
      return true;
    };
    const disabled = (element: Element) => element.matches(":disabled") || !!element.closest('[aria-disabled="true"]');
    const opaque = (colour: string) => colour.startsWith("rgb(") || /^rgba\(.*,\s*1\)$/.test(colour);
    /** Background colours from `start` upwards, nearest first, until an opaque one; whether an image is in the way. */
    const layers = (start: Element | null) => {
      const list: string[] = [];
      let image = false;
      for (let node = start; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.backgroundImage !== "none") image = true;
        list.push(style.backgroundColor);
        if (opaque(style.backgroundColor)) break;
      }
      return { list, image };
    };
    const outOfFlow = (node: Element) => ["absolute", "fixed", "sticky"].includes(getComputedStyle(node).position);
    /** Whether the backdrop found through the ancestors may not be what is painted behind the element. */
    const positioned = (element: Element) => {
      if (outOfFlow(element)) return true;
      for (let node = element.parentElement; node; node = node.parentElement) {
        if (opaque(getComputedStyle(node).backgroundColor)) return false;
        if (outOfFlow(node)) return true;
      }
      return false;
    };
    /** Colours painted just outside the element's box (topmost first, until an opaque one), or null when no point is in view. */
    const painted = (element: HTMLElement) => {
      element.scrollIntoView({ block: "center", inline: "center" });
      const box = element.getBoundingClientRect();
      const points = [[box.left - 2, box.top + box.height / 2], [box.right + 2, box.top + box.height / 2], [box.left + box.width / 2, box.top - 2], [box.left + box.width / 2, box.bottom + 2]];
      for (const [x, y] of points) {
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
        const list: string[] = [];
        let image = false;
        for (const node of document.elementsFromPoint(x, y)) {
          if (element.contains(node)) continue;
          const style = getComputedStyle(node);
          if (style.backgroundImage !== "none") image = true;
          list.push(style.backgroundColor);
          if (opaque(style.backgroundColor)) break;
        }
        return { list, image };
      }
      return null;
    };
    const backdrop = (element: HTMLElement) => {
      if (!positioned(element)) return { ...layers(element.parentElement), basis: "ancestors" as const, positioned: false };
      const seen = painted(element);
      return seen ? { ...seen, basis: "painted" as const, positioned: true } : { ...layers(element.parentElement), basis: "ancestors" as const, positioned: true };
    };
    const offscreen = (element: Element) => { const box = element.getBoundingClientRect(); return box.bottom + window.scrollY <= 0 || box.right + window.scrollX <= 0; };
    const borders = (style: CSSStyleDeclaration) => ["top", "right", "bottom", "left"].map(side => ({ width: Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) || 0, style: style.getPropertyValue(`border-${side}-style`), color: style.getPropertyValue(`border-${side}-color`) }));
    const selector = (element: Element) => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${element instanceof HTMLInputElement ? `[type=${element.type}]` : ""}${[...element.classList].slice(0, 2).map(name => `.${name}`).join("")}`;
    const look = (node: HTMLElement) => { const style = getComputedStyle(node); return { outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`, shadow: style.boxShadow }; };
    const samples: ControlSample[] = [];
    window.scrollTo(0, 0);
    for (const label of [...document.querySelectorAll(choices)] as HTMLLabelElement[]) {
      const input = label.querySelector(":scope > input") as HTMLInputElement | null;
      if (!input || !shown(label) || disabled(input)) continue;
      const style = getComputedStyle(label), text = (label.innerText ?? "").trim(), offscreenNow = offscreen(label), around = backdrop(label);
      samples.push({ selector: selector(label), text: text.slice(0, 30), kind: "choice", tag: "label", type: input.type, has_text: text !== "", aria_label: null, appearance: style.appearance, checked: input.checked, offscreen: offscreenNow,
        own: { background: style.backgroundColor, image: style.backgroundImage !== "none" }, borders: borders(style), adjacent: { layers: around.list, image: around.image, basis: around.basis, positioned: around.positioned }, focus: null });
    }
    window.scrollTo(0, 0);
    for (const element of [...document.querySelectorAll(controls)] as HTMLElement[]) {
      if (!shown(element) || disabled(element)) continue;
      const offscreenNow = offscreen(element);
      const style = getComputedStyle(element);
      const tag = element.tagName.toLowerCase(), type = element instanceof HTMLInputElement ? element.type : undefined;
      const buttonLike = tag === "button" || tag === "summary" || (tag === "input" && ["button", "submit", "reset"].includes(type ?? "")) || element.matches('[role="button"], [role="tab"]');
      const kind: "field" | "button" | "link" = tag === "a" && !buttonLike ? "link" : buttonLike ? "button" : "field";
      // Visible text only: an input button shows its value; any other control its rendered text. aria-label is apart.
      const text = (tag === "input" ? (buttonLike ? (element as HTMLInputElement).value : "") : element.innerText ?? "").trim();
      const ariaLabel = element.getAttribute("aria-label");
      const sides = borders(style);
      const around = backdrop(element);
      const nodes = ([["self", element], ["label", element.closest("label")], ["parent", element.parentElement]] as [string, HTMLElement | null][])
        .filter((entry): entry is [string, HTMLElement] => !!entry[1] && (entry[0] === "self" || entry[1] !== element));
      element.blur();
      const unfocused = nodes.map(([, node]) => look(node));
      element.focus({ focusVisible: true, preventScroll: true } as FocusOptions);
      let focus: ControlSample["focus"] = null;
      if (document.activeElement === element) {
        focus = {
          focus_visible: element.matches(":focus-visible"),
          nodes: nodes.map(([which, node], index) => {
            const now = look(node), nodeStyle = getComputedStyle(node), inside = layers(node), outside = layers(node.parentElement);
            return { which, outline: now.outline, outline_unfocused: unfocused[index].outline, outline_style: nodeStyle.outlineStyle, outline_width: Number.parseFloat(nodeStyle.outlineWidth) || 0, outline_color: nodeStyle.outlineColor,
              outline_offset: Number.parseFloat(nodeStyle.outlineOffset) || 0, shadow: now.shadow, shadow_unfocused: unfocused[index].shadow, layers_inside: inside.list, layers_outside: outside.list, image: inside.image || outside.image };
          }),
        };
        element.blur();
      }
      samples.push({ selector: selector(element), text: text.slice(0, 30), kind, tag, type, has_text: text !== "", aria_label: ariaLabel, appearance: style.appearance, offscreen: offscreenNow,
        in_choice: Boolean(element.parentElement?.matches(choices)),
        own: { background: style.backgroundColor, image: style.backgroundImage !== "none" }, borders: sides, adjacent: { layers: around.list, image: around.image, basis: around.basis, positioned: around.positioned }, focus });
    }
    window.scrollTo(0, 0);
    return samples;
  });
}
