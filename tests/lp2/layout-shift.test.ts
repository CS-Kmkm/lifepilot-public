import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AfterLoad, afterLoadWaitMs, revealAfter } from "../../src/features/lp2/detail";
import { SettingsProvider, useSettingsAnswer, useSettingsReady } from "../../src/features/lp2/settings/SettingsContext";
import { flushMicrotasks, renderHook } from "./hook-harness";

// AfterLoad's own timer runs on the hook harness (real React hooks everywhere else, so server rendering is unchanged).
vi.mock("react", async importOriginal => (await import("./hook-harness")).mockReact(await importOriginal<Record<string, unknown>>()));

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
  describe("bounded wait", () => {
    afterEach(() => { vi.useRealTimers(); });
    it("waits about a second at most, so a slow read above never withholds the content below", () => {
      expect(afterLoadWaitMs).toBeGreaterThanOrEqual(800);
      expect(afterLoadWaitMs).toBeLessThanOrEqual(1200);
    });
    it("reveals once the wait has passed, not before", () => {
      vi.useFakeTimers();
      const reveal = vi.fn();
      revealAfter(reveal);
      vi.advanceTimersByTime(afterLoadWaitMs - 1);
      expect(reveal).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(reveal).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(afterLoadWaitMs * 5);
      expect(reveal).toHaveBeenCalledTimes(1);
    });
    it("does not fire once cancelled (the part above answered first, or the part unmounted)", () => {
      vi.useFakeTimers();
      const reveal = vi.fn();
      const cancel = revealAfter(reveal);
      vi.advanceTimersByTime(afterLoadWaitMs / 2);
      cancel();
      vi.advanceTimersByTime(afterLoadWaitMs * 2);
      expect(reveal).not.toHaveBeenCalled();
    });
    describe("AfterLoad's own timer", () => {
      type Wrapper = ReactElement<{ "data-pending"?: string }>;
      const mount = (state: { settled: boolean }) => renderHook(() => AfterLoad({ settled: state.settled, children: "below" }) as Wrapper);
      const pending = (view: { current: Wrapper }) => view.current.props["data-pending"] !== undefined;
      it("lays out what sits below at afterLoadWaitMs when the part above has not settled, and keeps it shown", async () => {
        vi.useFakeTimers();
        const state = { settled: false }, view = mount(state);
        expect(pending(view)).toBe(true);
        vi.advanceTimersByTime(afterLoadWaitMs - 1); await flushMicrotasks();
        expect(pending(view)).toBe(true);
        vi.advanceTimersByTime(1); await flushMicrotasks();
        expect(pending(view)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        view.rerender();
        expect(pending(view)).toBe(false);
      });
      it("clears the timer when the part above settles first", async () => {
        vi.useFakeTimers();
        const state = { settled: false }, view = mount(state);
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(afterLoadWaitMs / 2);
        state.settled = true; view.rerender();
        expect(pending(view)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        // A later reload of the part above never hides it again.
        state.settled = false; view.rerender();
        expect(pending(view)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      });
      it("clears the timer on unmount and arms none when the part above has already settled", () => {
        vi.useFakeTimers();
        const view = mount({ settled: false });
        expect(vi.getTimerCount()).toBe(1);
        view.unmount();
        expect(vi.getTimerCount()).toBe(0);
        const settled = mount({ settled: true });
        expect(pending(settled)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      });
    });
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

describe("the shell's settings answer for Home", () => {
  const Probe = () => { const answer = useSettingsAnswer(); return createElement("output", null, answer === null ? "none" : String(answer.outcome)); };
  const render = (props: { enabled: boolean; early?: boolean }) => renderToStaticMarkup(createElement(SettingsProvider, { ...props, version: 0 } as ComponentProps<typeof SettingsProvider>, createElement(Probe)));
  it("has no answer before the shell's read for this page has answered, signed in or not", () => {
    expect(render({ enabled: true })).toBe("<output>null</output>");
    expect(render({ enabled: false, early: true })).toBe("<output>null</output>");
  });
  it("is absent outside a provider, so Home reads the settings itself", () => {
    expect(renderToStaticMarkup(createElement(Probe))).toBe("<output>none</output>");
  });
  it("is what Home decides from, instead of a second read of the same Query", () => {
    const home = readFileSync(join(process.cwd(), "src/features/lp2/HomeView.tsx"), "utf8");
    expect(home).toContain("useSavedSettings()");
    expect(home).not.toContain('useLoad<SettingsView>("/api/lp2/settings")');
  });
});
