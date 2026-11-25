import assert from "node:assert/strict";
import { test } from "node:test";
import { boundaryContrast, contrastRatio, evaluateContrast, flatten, focusContrast, focusParts, parseColor, shadowColors } from "./contrast.mjs";

const near = (actual, expected, tolerance = 0.01) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
const side = (color, width = 1, style = "solid") => ({ width, style, color });
const sample = (overrides = {}) => ({
  selector: "input#x", text: "", kind: "field", tag: "input", type: "text", has_text: false, appearance: "auto",
  own: { background: "rgb(255, 255, 255)", image: false }, borders: [1, 2, 3, 4].map(() => side("rgb(118, 118, 118)")),
  adjacent: { layers: ["rgb(255, 255, 255)"], image: false }, focus: null, ...overrides,
});
const node = (overrides = {}) => ({ which: "self", outline: "none 0px rgb(0, 0, 0)", outline_unfocused: "none 0px rgb(0, 0, 0)", outline_style: "none", outline_width: 0, outline_color: "rgb(0, 0, 0)", outline_offset: 0,
  shadow: "none", shadow_unfocused: "none", layers_inside: ["rgb(255, 255, 255)"], layers_outside: ["rgb(255, 255, 255)"], image: false, ...overrides });

test("parseColor reads computed rgb()/rgba() in both syntaxes and refuses other notations", () => {
  assert.deepEqual(parseColor("rgb(1, 2, 3)"), { r: 1, g: 2, b: 3, a: 1 });
  assert.deepEqual(parseColor("rgba(10, 20, 30, 0.5)"), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(parseColor("rgb(10 20 30 / 25%)"), { r: 10, g: 20, b: 30, a: 0.25 });
  assert.deepEqual(parseColor("transparent"), { r: 0, g: 0, b: 0, a: 0 });
  assert.equal(parseColor("oklch(0.5 0.1 120)"), null);
  assert.equal(parseColor("rgb(1, 2)"), null);
});

test("contrast ratios match the WCAG reference values", () => {
  const white = { r: 255, g: 255, b: 255, a: 1 }, black = { r: 0, g: 0, b: 0, a: 1 };
  near(contrastRatio(white, black), 21);
  near(contrastRatio(white, white), 1);
  near(contrastRatio(parseColor("rgb(118, 118, 118)"), white), 4.54);
  near(contrastRatio(parseColor("rgb(148, 148, 148)"), white), 3.03);
  near(contrastRatio(parseColor("rgb(149, 149, 149)"), white), 2.99);
});

test("translucent layers are composited onto the nearest opaque background (canvas white below all)", () => {
  assert.deepEqual(flatten([parseColor("rgba(0, 0, 0, 0.5)")]), { r: 127.5, g: 127.5, b: 127.5, a: 1 });
  assert.deepEqual(flatten([parseColor("rgba(0, 0, 0, 0.5)"), parseColor("rgb(0, 0, 0)")]), { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(flatten([parseColor("transparent"), parseColor("rgb(10, 20, 30)")]), { r: 10, g: 20, b: 30, a: 1 });
});

test("a field passes on a 4.5:1 border and fails on a pale one; the fill counts when it is stronger", () => {
  assert.deepEqual(boundaryContrast(sample()), { status: "measured", ratio: 4.54, pass: true, basis: "border", color: "#767676", background: "#ffffff" });
  const pale = boundaryContrast(sample({ borders: [1, 2, 3, 4].map(() => side("rgb(221, 227, 214)")) }));
  assert.equal(pale.status, "measured"); assert.equal(pale.pass, false); assert.ok(pale.ratio < 3);
  const filled = boundaryContrast(sample({ own: { background: "rgb(41, 76, 60)", image: false }, borders: [1, 2, 3, 4].map(() => side("rgb(41, 76, 60)")) }));
  assert.equal(filled.pass, true);
  // A hidden or zero-width border does not count; only the bottom border is visible here.
  const bottom = boundaryContrast(sample({ borders: [side("rgb(0, 0, 0)", 0), side("rgb(0, 0, 0)", 1, "none"), side("rgb(0, 0, 0)"), side("rgb(0, 0, 0)", 1, "hidden")] }));
  assert.equal(bottom.ratio, 21);
});

test("native controls, images and fields without a boundary are classified, not guessed", () => {
  assert.equal(boundaryContrast(sample({ type: "checkbox" })).status, "native");
  assert.equal(boundaryContrast(sample({ type: "checkbox", appearance: "none" })).status, "measured");
  assert.equal(boundaryContrast(sample({ adjacent: { layers: ["transparent"], image: true } })).status, "unmeasurable");
  assert.equal(boundaryContrast(sample({ own: { background: "transparent", image: false }, borders: [] })).status, "no_boundary");
  assert.equal(boundaryContrast(sample({ kind: "link", tag: "a", own: { background: "transparent", image: false }, borders: [] })).status, "not_applicable");
});

test("focus parts: only what appears on focus, outline and new shadows, inside or outside", () => {
  assert.deepEqual(shadowColors("rgb(1, 2, 3) 0px 0px 0px 3px, rgba(0, 0, 0, 0.1) 0px 1px 0px 0px inset"), [{ color: "rgb(1, 2, 3)", inset: false, visible: true }, { color: "rgba(0, 0, 0, 0.1)", inset: true, visible: true }]);
  assert.deepEqual(shadowColors("rgb(1, 2, 3) 0px 0px 0px 0px"), [], "a shadow without blur or spread draws nothing");
  const ring = node({ outline: "solid 3px rgb(30, 60, 46)", outline_style: "solid", outline_width: 3, outline_color: "rgb(30, 60, 46)", outline_offset: 2,
    shadow: "rgb(9, 9, 9) 0px 0px 0px 2px, rgb(5, 5, 5) 0px 8px 22px -16px", shadow_unfocused: "rgb(5, 5, 5) 0px 8px 22px -16px" });
  assert.deepEqual(focusParts({ nodes: [ring, node({ which: "label" })] }).map(part => [part.kind, part.color, part.inside]), [["outline (self)", "rgb(30, 60, 46)", false], ["box-shadow (self)", "rgb(9, 9, 9)", false]]);
  assert.equal(focusContrast(sample({ focus: { focus_visible: true, nodes: [node()] } })).status, "no_indicator");
  assert.equal(focusContrast(sample()).status, "not_focusable");
});

test("focus contrast compares the indicator with the background it is drawn on", () => {
  const dark = { layers_outside: ["rgb(30, 60, 46)"], layers_inside: ["rgb(255, 255, 255)"] };
  const outer = node({ ...dark, outline: "solid 3px rgb(30, 60, 46)", outline_style: "solid", outline_width: 3, outline_color: "rgb(30, 60, 46)", outline_offset: 2 });
  assert.equal(focusContrast(sample({ focus: { focus_visible: true, nodes: [outer] } })).pass, false, "a dark ring on the same dark background");
  const inner = { ...outer, outline_offset: -4 };
  assert.equal(focusContrast(sample({ focus: { focus_visible: true, nodes: [inner] } })).pass, true, "drawn inside on the white control");
});

test("evaluateContrast lists failures per check and counts statuses", () => {
  const result = evaluateContrast([
    sample(), sample({ selector: "input#pale", borders: [side("rgb(221, 227, 214)")] }), sample({ selector: "input#bare", own: { background: "transparent", image: false }, borders: [] }),
    sample({ selector: "button.ghost", kind: "button", tag: "button", has_text: true, own: { background: "transparent", image: false }, borders: [] }),
    sample({ type: "radio" }),
  ]);
  assert.deepEqual(result.totals.boundary, { measured: 2, no_boundary: 2, native: 1 });
  assert.equal(result.totals.min_ratio.button, null);
  assert.ok(result.totals.min_ratio.field < 3 && result.totals.min_ratio.focus === null);
  assert.deepEqual(result.failures.map(failure => [failure.selector, failure.check, failure.basis]), [["input#pale", "boundary", "border"], ["input#bare", "boundary", "none"]]);
});

test("offscreen controls, icon-only controls and choices: classified apart, with the unmeasured share", () => {
  const result = evaluateContrast([
    sample({ selector: "a.lp2-skip", kind: "link", tag: "a", has_text: true, offscreen: true }),
    sample({ selector: "button.icon", kind: "button", tag: "button", has_text: false, aria_label: "閉じる", own: { background: "transparent", image: false }, borders: [] }),
    sample({ selector: "button.text", kind: "button", tag: "button", has_text: true, own: { background: "transparent", image: false }, borders: [] }),
    sample({ selector: "label.lp2-chip", kind: "choice", tag: "label", has_text: true, checked: false, borders: [side("rgb(198, 207, 191)")] }),
    sample({ type: "radio", in_choice: false }),
  ]);
  assert.equal(result.totals.boundary.offscreen, 1);
  assert.deepEqual(result.observations.map(item => [item.selector, item.status, item.aria_label]), [["button.icon", "unmeasured_graphic", "閉じる"], ["button.text", "no_boundary", null]]);
  assert.deepEqual(result.failures.map(item => [item.selector, item.kind, item.checked]), [["label.lp2-chip", "choice", false]]);
  assert.equal(result.totals.unmeasured_share, 0.25, "1 native of the 4 samples that are not offscreen");
});

test("audit r2: a choice label's focus is measured via its input, and wrapped natives do not count as unmeasured", () => {
  const choice = { kind: "choice", tag: "label", has_text: true, focus: null, boundary: null };
  assert.equal(focusContrast(choice).status, "via_input");
  assert.equal(focusContrast({ kind: "button", focus: null }).status, "not_focusable");
  const native = { kind: "field", tag: "input", type: "radio", appearance: "auto", focus: null };
  // Old runs (no in_choice flag): as many natives as choice labels are left out.
  const { totals } = evaluateContrast([native, native, choice, choice]);
  assert.equal(totals.boundary.native, 2);
  assert.equal(totals.unmeasured_share, 0);
  // New runs: only flagged natives are left out.
  const flagged = evaluateContrast([{ ...native, in_choice: true }, { ...native, in_choice: false }, choice]).totals;
  assert.equal(flagged.unmeasured_share, 0.33, "1 unflagged native of 3 samples");
});
