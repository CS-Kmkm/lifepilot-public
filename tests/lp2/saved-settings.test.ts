import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings, type SettingsView } from "@/contracts/lp2-settings";
import type { Outcome } from "@/features/lp2/api";
import { renderHook, settle } from "./hook-harness";

// #231 B11: Home starts from the shell's own read of the saved settings. That answer belongs to one login, path and save
// (SettingsProvider); Home keeps its last good answer while the shell reads again after a save, but never across a login
// change, and a 401 ends the login. Both run here on the hook harness with the shell, the path and getJson replaced.
vi.mock("react", async importOriginal => (await import("./hook-harness")).mockReact(await importOriginal<Record<string, unknown>>()));
const env = vi.hoisted(() => ({
  authVersion: 1, path: "/", expire: (() => {}) as () => void,
  shared: null as { outcome: unknown; reload(): void } | null,
  getJson: ((): Promise<unknown> => new Promise(() => {})) as (url: string) => Promise<unknown>,
}));
vi.mock("@/features/lp2/Shell", () => ({ useShell: () => ({ expire: env.expire, authVersion: env.authVersion }) }));
vi.mock("@/features/lp2/hooks", () => ({ useLoad: () => ({ outcome: null, current: null, problem: null, reload: () => {}, dataKey: null }) }));
vi.mock("next/navigation", async importOriginal => ({ ...await importOriginal<object>(), usePathname: () => env.path }));
vi.mock("@/features/lp2/api", async importOriginal => ({ ...await importOriginal<object>(), getJson: (url: string) => env.getJson(url) }));
vi.mock("@/features/lp2/settings/SettingsContext", async importOriginal => ({ ...await importOriginal<object>(), useSettingsAnswer: () => env.shared }));
const { useSavedSettings } = await import("@/features/lp2/settings/useSavedSettings");
const { SettingsProvider } = await import("@/features/lp2/settings/SettingsContext");

const answer = (label: string): Outcome<SettingsView> => ({ kind: "ok", data: { config: defaultSettings(), label } as unknown as SettingsView });
let expire: ReturnType<typeof vi.fn>;
beforeEach(() => { env.authVersion = 1; env.path = "/"; expire = vi.fn(); env.expire = expire as unknown as () => void; env.shared = null; });

describe("useSavedSettings", () => {
  const reload = () => {};
  const share = (outcome: Outcome<SettingsView> | null) => { env.shared = { outcome, reload }; };
  it("keeps the last good answer while the shell reads again, then takes the new one", () => {
    const first = answer("first"), second = answer("second");
    share(first);
    const view = renderHook(() => useSavedSettings());
    expect(view.current.outcome).toBe(first);
    share(null); view.rerender();
    expect(view.current.outcome).toBe(first);
    share(second); view.rerender();
    expect(view.current.outcome).toBe(second);
  });
  it("does not keep an answer across a login change: Home shows loading until the new login's answer", () => {
    const old = answer("old login"), fresh = answer("new login");
    share(old);
    const view = renderHook(() => useSavedSettings());
    env.authVersion = 2; share(null); view.rerender();
    expect(view.current.outcome).toBeNull();
    share(fresh); view.rerender();
    expect(view.current.outcome).toBe(fresh);
    // Back to a re-read under the same (new) login: the new login's answer is kept.
    share(null); view.rerender();
    expect(view.current.outcome).toBe(fresh);
  });
  it("does not keep a failed answer", () => {
    share({ kind: "unknown", message: "failed" });
    const view = renderHook(() => useSavedSettings());
    share(null); view.rerender();
    expect(view.current.outcome).toBeNull();
  });
  it("ends the login when the shell's answer is unauthenticated", () => {
    share(answer("good"));
    const view = renderHook(() => useSavedSettings());
    expect(expire).not.toHaveBeenCalled();
    share({ kind: "unauthenticated" }); view.rerender();
    expect(expire).toHaveBeenCalledTimes(1);
    expect(view.current.outcome).toEqual({ kind: "unauthenticated" });
  });
});

describe("SettingsProvider answer", () => {
  let reads: { url: string; resolve(outcome: Outcome<SettingsView>): void }[];
  beforeEach(() => {
    reads = [];
    env.getJson = url => new Promise(resolve => reads.push({ url, resolve }));
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  type Tree = ReactElement<{ value: unknown; children: ReactElement<{ value: { outcome: Outcome<SettingsView> | null } }> }>;
  const render = (props: { enabled: boolean; version: () => number }) =>
    renderHook(() => SettingsProvider({ enabled: props.enabled, version: props.version(), children: null }) as Tree);
  const shown = (view: { current: Tree }) => view.current.props.children.props.value.outcome;
  it("gives its answer for the current login and path only, and ignores an answer that arrives for another", async () => {
    const view = render({ enabled: true, version: () => env.authVersion });
    expect(shown(view)).toBeNull();
    expect(reads).toHaveLength(1);
    // The path changes before the first read answers: that answer is for another path and changes nothing.
    env.path = "/manage/tasks"; view.rerender();
    expect(reads).toHaveLength(2);
    reads[0].resolve(answer("old path")); await settle();
    expect(shown(view)).toBeNull();
    const current = answer("current path");
    reads[1].resolve(current); await settle();
    expect(shown(view)).toBe(current);
    // Another login: the answer of the previous one is not given, and a late answer for it is ignored.
    env.authVersion = 2; view.rerender();
    expect(shown(view)).toBeNull();
    env.authVersion = 3; view.rerender();
    expect(reads).toHaveLength(4);
    reads[2].resolve(answer("login 2")); await settle();
    expect(shown(view)).toBeNull();
    const relogin = answer("login 3");
    reads[3].resolve(relogin); await settle();
    expect(shown(view)).toBe(relogin);
  });
  it("gives no answer while signed out", async () => {
    const view = render({ enabled: false, version: () => 1 });
    expect(reads).toHaveLength(0);
    expect(shown(view)).toBeNull();
  });
});
