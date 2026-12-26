// A small hook runtime for vitest without a DOM: a test file replaces React's state, ref, memo and effect hooks with
// these (vi.mock("react", ...) with mockReact), mocks every module whose hooks read a context, and renders a hook or a
// component as a plain function. State updates made during a render re-render at once (as React does); updates made
// outside a render are batched into one re-render on the next microtask (await settle()). Effects run after each
// commit when their deps changed, layout effects first; unmount runs every cleanup. Outside renderHook the real hooks
// are used, so react-dom/server keeps working in the same file.
type Deps = readonly unknown[] | undefined;
type Cleanup = void | (() => void);
interface EffectSlot { kind: "effect"; layout: boolean; deps: Deps; cleanup: Cleanup; next?: { create: () => Cleanup; deps: Deps } }

let active: Instance<unknown> | null = null;

class Instance<R> {
  slots: unknown[] = [];
  index = 0;
  dirty = false;
  scheduled = false;
  mounted = true;
  value!: R;
  constructor(private readonly body: () => R) {}
  render() {
    for (let pass = 0; ; pass++) {
      if (pass > 50) throw new Error("too many re-renders");
      this.dirty = false; this.index = 0;
      const previous = active; active = this as Instance<unknown>;
      try { this.value = this.body(); } finally { active = previous; }
      if (!this.dirty) break;
    }
    this.commit();
  }
  commit() {
    for (const layout of [true, false]) {
      for (const slot of this.slots) {
        if (!isEffect(slot) || slot.layout !== layout || !slot.next) continue;
        const { create, deps } = slot.next; slot.next = undefined;
        if (typeof slot.cleanup === "function") slot.cleanup();
        slot.deps = deps; slot.cleanup = create();
      }
    }
    if (this.dirty) { this.dirty = false; this.render(); }
  }
  slot<T>(init: () => T): { value: T; fresh: boolean } {
    const at = this.index++;
    if (at >= this.slots.length) { this.slots.push(init()); return { value: this.slots[at] as T, fresh: true }; }
    return { value: this.slots[at] as T, fresh: false };
  }
  update() {
    if (!this.mounted) return;
    if (active === (this as Instance<unknown>)) { this.dirty = true; return; }
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; if (this.mounted) this.render(); });
  }
  unmount() {
    this.mounted = false;
    for (const layout of [true, false]) for (const slot of this.slots) if (isEffect(slot) && slot.layout === layout && typeof slot.cleanup === "function") { slot.cleanup(); slot.cleanup = undefined; }
  }
}
const isEffect = (slot: unknown): slot is EffectSlot => typeof slot === "object" && slot !== null && (slot as EffectSlot).kind === "effect";
const same = (a: Deps, b: Deps) => a !== undefined && b !== undefined && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));

function fakeState<T>(init: T | (() => T)) {
  const instance = active!;
  const { value: cell } = instance.slot(() => {
    const box = { state: typeof init === "function" ? (init as () => T)() : init, set: (next: T | ((current: T) => T)) => {
      const value = typeof next === "function" ? (next as (current: T) => T)(box.state) : next;
      if (Object.is(value, box.state)) return;
      box.state = value; instance.update();
    } };
    return box;
  });
  return [cell.state, cell.set] as const;
}
function fakeRef<T>(init: T) { return active!.slot(() => ({ current: init })).value; }
function fakeMemo<T>(factory: () => T, deps: Deps) {
  const { value: cell, fresh } = active!.slot(() => ({ deps, value: undefined as T }));
  if (fresh || !same(cell.deps, deps)) { cell.value = factory(); cell.deps = deps; }
  return cell.value;
}
function fakeCallback<T>(callback: T, deps: Deps) { return fakeMemo(() => callback, deps); }
function effect(layout: boolean) {
  return (create: () => Cleanup, deps?: Deps) => {
    const { value: cell, fresh } = active!.slot<EffectSlot>(() => ({ kind: "effect", layout, deps: undefined, cleanup: undefined }));
    if (fresh || !same(cell.deps, deps)) cell.next = { create, deps };
  };
}
const fakes = { useState: fakeState, useRef: fakeRef, useMemo: fakeMemo, useCallback: fakeCallback, useEffect: effect(false), useLayoutEffect: effect(true) };

/** The react module for vi.mock: the fakes while renderHook renders, the real hooks otherwise. */
export function mockReact<M extends Record<string, unknown>>(real: M): M {
  const pick = <K extends keyof typeof fakes>(name: K) => ((...args: unknown[]) => active ? (fakes[name] as (...a: unknown[]) => unknown)(...args) : (real[name] as (...a: unknown[]) => unknown)(...args));
  const hooks = Object.fromEntries((Object.keys(fakes) as (keyof typeof fakes)[]).map(name => [name, pick(name)]));
  return { ...real, ...hooks, default: { ...(real.default as object), ...hooks } };
}

/** Renders body like a component: result.current is the latest return value. */
export function renderHook<R>(body: () => R) {
  const instance = new Instance(body);
  instance.render();
  return {
    get current() { return instance.value; },
    rerender() { instance.render(); },
    unmount() { instance.unmount(); },
  };
}
/** Lets pending promises and the batched re-render run. */
export async function settle() { for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setTimeout(resolve, 0)); }
/** Lets the batched re-render run under fake timers (microtasks are not faked). */
export async function flushMicrotasks() { for (let i = 0; i < 10; i++) await Promise.resolve(); }
