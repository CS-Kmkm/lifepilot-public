// Non-text contrast (WCAG 2.x SC 1.4.11, 3:1) of UI components and focus indicators (#240 A). Pure functions: the
// browser only collects computed colours (tests/browser/eval/inspect.ts controlSamples), and this module computes the
// ratios, so the arithmetic is unit-tested here. Colours are composited (alpha "over") onto the nearest opaque
// background; a background image or gradient anywhere in that chain makes the sample unmeasurable (not guessed).
// Limits: element opacity, filters, blend modes, SVG/icon graphics and controls drawn by the browser itself
// (checkbox/radio/range/color/file with native appearance) are not measured; they are counted apart.
// Background behind a control: normally the ancestors' backgrounds. A control taken out of the flow (position absolute,
// fixed or sticky on it or between it and the first opaque ancestor) may lie over something else; the browser then
// samples what is painted just outside its box (document.elementsFromPoint, adjacent.basis "painted") and falls back to
// the ancestors (basis "ancestors", positioned true) when no point outside the box is in the viewport. A control whose
// box lies outside the page until it is focused (a skip link) is "offscreen": its boundary is not measured, its focus
// indicator is.

export const NON_TEXT_MIN = 3;
const WHITE = Object.freeze({ r: 255, g: 255, b: 255, a: 1 });

/** Parses a computed CSS colour: rgb()/rgba() in comma or space syntax, or `transparent`. Anything else is null. */
export function parseColor(text) {
  if (typeof text !== "string") return null;
  const value = text.trim().toLowerCase();
  if (value === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const match = /^rgba?\(\s*([^)]*)\)$/.exec(value);
  if (!match) return null;
  const parts = match[1].split(/\s*[,/]\s*|\s+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const channel = part => (part.endsWith("%") ? (Number(part.slice(0, -1)) * 255) / 100 : Number(part));
  const alpha = parts[3] === undefined ? 1 : parts[3].endsWith("%") ? Number(parts[3].slice(0, -1)) / 100 : Number(parts[3]);
  const [r, g, b] = parts.slice(0, 3).map(channel);
  if (![r, g, b, alpha].every(Number.isFinite)) return null;
  const clamp = (number, max) => Math.min(max, Math.max(0, number));
  return { r: clamp(r, 255), g: clamp(g, 255), b: clamp(b, 255), a: clamp(alpha, 1) };
}

/** Source-over compositing of `top` on `bottom`. */
export function over(top, bottom) {
  const a = top.a + bottom.a * (1 - top.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = key => (top[key] * top.a + bottom[key] * bottom.a * (1 - top.a)) / a;
  return { r: mix("r"), g: mix("g"), b: mix("b"), a };
}

/** The opaque colour seen through background layers listed nearest first; what lies under all of them is `base` (canvas white). */
export function flatten(layers, base = WHITE) {
  let colour = base;
  for (const layer of [...layers].reverse()) colour = over(layer, colour);
  return { ...colour, a: 1 };
}

/** WCAG relative luminance of an sRGB colour (0-255 channels). */
export function luminance({ r, g, b }) {
  const linear = channel => { const value = channel / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG contrast ratio (1-21) of two opaque colours. */
export function contrastRatio(first, second) {
  const [light, dark] = [luminance(first), luminance(second)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const round = value => Math.round(value * 100) / 100;
const hex = ({ r, g, b }) => `#${[r, g, b].map(value => Math.round(value).toString(16).padStart(2, "0")).join("")}`;
const parsedLayers = layers => { const parsed = layers.map(parseColor); return parsed.every(Boolean) ? parsed : null; };

/** Shadow colours of a computed box-shadow list (`rgb(...) 0px 0px 0px 3px, ...`), with whether each is inset. */
export function shadowColors(text) {
  if (!text || text === "none") return [];
  return text.split(/,(?![^(]*\))/).map(part => {
    const colour = /rgba?\([^)]*\)/.exec(part)?.[0] ?? null;
    const lengths = part.replace(/rgba?\([^)]*\)/, "").match(/-?[\d.]+px/g)?.map(length => Number.parseFloat(length)) ?? [];
    // Drawn when it is offset, blurred or spread; a shadow of zeros paints nothing.
    return { color: colour, inset: /\binset\b/.test(part), visible: lengths.some(length => length !== 0) };
  }).filter(shadow => shadow.color && shadow.visible);
}

const NATIVE_TYPES = new Set(["checkbox", "radio", "range", "color", "file"]);

/**
 * Boundary contrast of one control against its adjacent background. Sample (from controlSamples):
 * { kind: "field" | "button" | "link" | "choice", tag, type, has_text (visible text only), aria_label, appearance, offscreen,
 *   own: { background, image }, borders: [{ width, style, color }] x4, adjacent: { layers: [colour, ...] nearest first, image, basis, positioned } }.
 * kind "choice": a label that wraps a native radio/checkbox (chips, segmented choices); its boundary is measured in the
 * state it is shown in (checked true/false), never by toggling it.
 * The control is identified by its border (each visible side, composited over its own fill) or by its fill; the higher
 * ratio counts, as either suffices under 1.4.11. Result status:
 * - measured: ratio (and pass = ratio >= 3);
 * - native: drawn by the browser (native checkbox, radio, ...): computed styles do not describe it;
 * - unmeasurable: a background image/gradient in the chain, or an unparsable colour;
 * - no_boundary: neither a visible border nor a fill that differs from the background (a field without a boundary is an
 *   issue; a button or link identified by its text is not, per Understanding 1.4.11);
 * - not_applicable: a text link without border or fill (text contrast is axe's color-contrast);
 * - offscreen: outside the page until focused (only its focus indicator is measured).
 */
export function boundaryContrast(sample) {
  if (sample.offscreen) return { status: "offscreen" };
  if (sample.tag === "input" && NATIVE_TYPES.has(sample.type) && sample.appearance !== "none") return { status: "native" };
  if (sample.own?.image || sample.adjacent?.image) return { status: "unmeasurable", reason: "background image or gradient" };
  const layers = parsedLayers(sample.adjacent?.layers ?? []), fillColour = parseColor(sample.own?.background ?? "transparent");
  if (!layers || !fillColour) return { status: "unmeasurable", reason: "unparsable colour" };
  const adjacent = flatten(layers), fill = flatten([fillColour], adjacent);
  const candidates = [];
  if (fillColour.a > 0) candidates.push({ basis: "background", color: fill, ratio: contrastRatio(fill, adjacent) });
  for (const side of sample.borders ?? []) {
    const colour = parseColor(side.color);
    if (!colour || colour.a === 0 || !(side.width >= 1) || ["none", "hidden"].includes(side.style)) continue;
    const seen = flatten([colour], fill);
    candidates.push({ basis: "border", color: seen, ratio: contrastRatio(seen, adjacent) });
  }
  const visible = candidates.filter(candidate => candidate.ratio > 1.005);
  if (!visible.length) return sample.kind === "link" && !candidates.length ? { status: "not_applicable" } : { status: "no_boundary", background: hex(adjacent) };
  const best = visible.reduce((first, second) => (second.ratio > first.ratio ? second : first));
  return { status: "measured", ratio: round(best.ratio), pass: best.ratio >= NON_TEXT_MIN, basis: best.basis, color: hex(best.color), background: hex(adjacent) };
}

/**
 * The parts of a focus indicator: on each node (the control, its wrapping label, its parent) whose outline or box-shadow
 * differs between focused and unfocused, the outline (style not none, width > 0) and each shadow present only when
 * focused. A part drawn outside the box (outline offset >= 0, outer shadow) lies on the background around the node; one
 * drawn inside (negative offset, inset shadow) on the node's own background.
 */
export function focusParts(focus) {
  const parts = [];
  for (const node of focus?.nodes ?? []) {
    const outlineChanged = node.outline !== node.outline_unfocused, shadowChanged = node.shadow !== node.shadow_unfocused;
    if (!outlineChanged && !shadowChanged) continue;
    if (outlineChanged && node.outline_style !== "none" && node.outline_width > 0) parts.push({ kind: `outline (${node.which})`, color: node.outline_color, inside: node.outline_offset < 0, node });
    if (shadowChanged) {
      const before = new Set(shadowColors(node.shadow_unfocused).map(shadow => `${shadow.color}|${shadow.inset}`));
      for (const shadow of shadowColors(node.shadow)) if (!before.has(`${shadow.color}|${shadow.inset}`)) parts.push({ kind: `box-shadow (${node.which})`, color: shadow.color, inside: shadow.inset, node });
    }
  }
  return parts;
}

/**
 * Focus indicator contrast. sample.focus: null when the control could not be focused; otherwise { focus_visible, nodes:
 * [{ which, outline, outline_unfocused, outline_style, outline_width, outline_color, outline_offset, shadow, shadow_unfocused,
 * layers_inside, layers_outside, image }] }. Each part of the indicator (focusParts) is compared with the background it is
 * drawn on; the most visible part counts.
 */
export function focusContrast(sample) {
  const focus = sample.focus;
  // A choice label is not focused itself: its focus ring is measured on the input it wraps (a sample of its own).
  if (!focus) return { status: sample.kind === "choice" ? "via_input" : "not_focusable" };
  const parts = focusParts(focus);
  if (!parts.length) return { status: "no_indicator" };
  const results = [];
  for (const part of parts) {
    if (part.node.image) continue;
    const layers = parsedLayers(part.inside ? part.node.layers_inside : part.node.layers_outside), colour = parseColor(part.color);
    if (!layers || !colour || colour.a === 0) continue;
    const background = flatten(layers), seen = flatten([colour], background);
    results.push({ ratio: contrastRatio(seen, background), color: hex(seen), background: hex(background), basis: part.kind });
  }
  if (!results.length) return { status: "unmeasurable", reason: "background image or gradient, or unparsable colour" };
  const best = results.reduce((first, second) => (second.ratio > first.ratio ? second : first));
  return { status: "measured", ratio: round(best.ratio), pass: best.ratio >= NON_TEXT_MIN, basis: best.basis, color: best.color, background: best.background };
}

/** Share of boundary samples that could not be measured above which the route's result is flagged as incomplete. */
export const UNMEASURED_SHARE_MAX = 0.2;

/**
 * Summary of one route: counts per status, the failures (boundary below 3:1, field without boundary, focus below 3:1)
 * and observations that are not failures: buttons/links without a boundary (identified by their text), and icon-only
 * controls without visible text or boundary ("unmeasured_graphic": the icon itself is a graphic this check cannot read).
 * unmeasured_share: boundary samples that are unmeasurable or native, over all boundary samples except offscreen ones.
 * A native radio/checkbox wrapped by a sampled choice label (`in_choice: true`, set by the capture) is measured through
 * that label and not counted as unmeasured. Samples from runs before that flag existed carry no `in_choice`; then as
 * many natives as there are choice samples are left out (each choice label wraps exactly one input).
 */
export function evaluateContrast(samples) {
  // min_ratio: the lowest measured ratio per check and kind of control (null when none was measured).
  const totals = { controls: samples.length, boundary: {}, focus: {}, min_ratio: { field: null, button: null, link: null, choice: null, focus: null }, unmeasured_share: null };
  const observations = [];
  const lowest = (key, ratio) => { totals.min_ratio[key] = totals.min_ratio[key] === null ? ratio : Math.min(totals.min_ratio[key], ratio); };
  const failures = [];
  for (const sample of samples) {
    const boundary = boundaryContrast(sample), focus = focusContrast(sample);
    totals.boundary[boundary.status] = (totals.boundary[boundary.status] ?? 0) + 1;
    if (boundary.status === "measured") lowest(sample.kind, boundary.ratio);
    if (focus.status === "measured") lowest("focus", focus.ratio);
    totals.focus[focus.status] = (totals.focus[focus.status] ?? 0) + 1;
    const where = { selector: sample.selector, text: sample.text ?? "", kind: sample.kind, has_text: Boolean(sample.has_text), ...(sample.kind === "choice" ? { checked: Boolean(sample.checked) } : {}),
      ...(sample.adjacent?.positioned ? { background_basis: sample.adjacent.basis ?? "ancestors" } : {}) };
    if (boundary.status === "no_boundary" && sample.kind !== "field") observations.push({ ...where, status: sample.has_text ? "no_boundary" : "unmeasured_graphic", aria_label: sample.aria_label ?? null });
    if (boundary.status === "measured" && !boundary.pass) failures.push({ ...where, check: "boundary", ratio: boundary.ratio, basis: boundary.basis, color: boundary.color, background: boundary.background });
    if (boundary.status === "no_boundary" && sample.kind === "field") failures.push({ ...where, check: "boundary", ratio: 1, basis: "none", color: null, background: boundary.background });
    if (focus.status === "measured" && !focus.pass) failures.push({ ...where, check: "focus", ratio: focus.ratio, basis: focus.basis, color: focus.color, background: focus.background });
  }
  const counted = samples.length - (totals.boundary.offscreen ?? 0);
  const flagged = samples.some(sample => "in_choice" in sample);
  const wrapped = flagged ? samples.filter(sample => sample.in_choice && boundaryContrast(sample).status === "native").length : samples.filter(sample => sample.kind === "choice").length;
  const natives = Math.max(0, (totals.boundary.native ?? 0) - wrapped);
  totals.unmeasured_share = counted ? round(((totals.boundary.unmeasurable ?? 0) + natives) / counted) : null;
  return { totals, failures, observations };
}
