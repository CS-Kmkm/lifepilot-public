import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AfterLoad } from "../../src/features/lp2/detail";
import { SettingsProvider, useSettingsReady } from "../../src/features/lp2/settings/SettingsContext";

// #231 B11: layout shift. A part that loads late never pushes what sits below it (AfterLoad), and the menu is laid out
// once with the saved settings (useSettingsReady), not first with the defaults and then rearranged.
describe("AfterLoad", () => {
  it("mounts what sits below at once but keeps it out of the layout until the part above has settled", () => {
    const pending = renderToStaticMarkup(createElement(AfterLoad, { settled: false } as ComponentProps<typeof AfterLoad>, createElement("p", null, "below")));
    expect(pending).toContain("data-pending");
    expect(pending).toContain("<p>below</p>");
    const settled = renderToStaticMarkup(createElement(AfterLoad, { settled: true } as ComponentProps<typeof AfterLoad>, createElement("p", null, "below")));
    expect(settled).not.toContain("data-pending");
    expect(settled).toContain("<p>below</p>");
  });
  it("takes no box of its own and is not laid out while pending", () => {
    const css = readFileSync(join(__dirname, "../../src/features/lp2/lp2.css"), "utf8");
    expect(css).toMatch(/\.lp2-after-load \{ display: contents; \}/);
    expect(css).toMatch(/\.lp2-after-load\[data-pending\] \{ display: none; \}/);
  });
});

describe("settings readiness for the menu", () => {
  const Probe = () => createElement("output", null, String(useSettingsReady()));
  const render = (props: { enabled: boolean; early?: boolean }) => renderToStaticMarkup(createElement(SettingsProvider, { ...props, version: 0 } as ComponentProps<typeof SettingsProvider>, createElement(Probe)));
  it("is not ready while signed in and the saved settings have not answered", () => {
    expect(render({ enabled: true })).toBe("<output>false</output>");
  });
  it("is ready when not signed in (nothing to wait for) and outside a provider", () => {
    expect(render({ enabled: false })).toBe("<output>true</output>");
    expect(render({ enabled: false, early: true })).toBe("<output>true</output>");
    expect(renderToStaticMarkup(createElement(Probe))).toBe("<output>true</output>");
  });
});
