import { createElement, type FunctionComponent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  Button, Card, Dialog, Field, Input, List, Notification, Select, StatusBadge, Tabs, Textarea,
  buttonClassName, describedBy, fieldIds, focusReturnTarget, notificationRole, notificationTones, selectedTabIndex, statusTones, tabTargetIndex,
  type NotificationTone, type StatusTone,
} from "@/features/lp2/primitives";

// #231 B06: the LP2 primitives' ARIA wiring, states and keyboard helpers, without a browser. Markup is rendered on the
// server (the same HTML the first paint gets); the interactive parts are pure helpers checked directly.
const h = <P extends object>(type: FunctionComponent<P>, props: Omit<P, "children">, ...children: ReactNode[]) => createElement(type, props as P, ...children);
const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const attr = (markup: string, tag: string, name: string) => markup.match(new RegExp(`<${tag}\\b[^>]*\\s${name}="([^"]*)"`))?.[1];
const noop = () => {};

describe("Button", () => {
  it("maps variants and sizes onto the existing .lp2-button classes and defaults to type=button", () => {
    expect(buttonClassName()).toBe("lp2-button");
    expect(buttonClassName({ variant: "primary" })).toBe("lp2-button lp2-primary");
    expect(buttonClassName({ variant: "quiet", size: "sm" })).toBe("lp2-button lp2-quiet lp2-button-sm");
    expect(buttonClassName({ variant: "danger", className: "lp2-wide" })).toBe("lp2-button lp2-danger lp2-wide");
    const markup = html(createElement(Button, { variant: "primary" }, "保存"));
    expect(markup).toBe('<button type="button" class="lp2-button lp2-primary">保存</button>');
    expect(attr(html(createElement(Button, { type: "submit" }, "保存")), "button", "type")).toBe("submit");
  });
  it("marks loading with aria-busy, a spinner shape and text, keeping the button focusable", () => {
    const loading = html(createElement(Button, { variant: "primary", loading: true }, "保存"));
    expect(attr(loading, "button", "aria-busy")).toBe("true");
    expect(attr(loading, "button", "aria-disabled")).toBe("true");
    expect(loading).not.toMatch(/\sdisabled=""/);
    expect(loading).toContain('<span class="lp2-spinner" aria-hidden="true"></span>');
    expect(loading).toContain('<span class="lp2-visually-hidden">（処理中）</span>');
    const labelled = html(createElement(Button, { loading: true, loadingLabel: "保存しています…" }, "保存"));
    expect(labelled).toContain("保存しています…");
    expect(labelled).not.toContain(">保存<");
    expect(labelled).not.toContain("（処理中）");
  });
  it("uses the native disabled state, and has no busy or aria-disabled marks when idle", () => {
    const disabled = html(createElement(Button, { disabled: true }, "送信"));
    expect(disabled).toMatch(/\sdisabled=""/);
    expect(disabled).not.toContain("aria-busy");
    expect(html(createElement(Button, null, "送信"))).not.toContain("aria-disabled");
  });
});

describe("Field, Input, Select, Textarea", () => {
  it("links the label, hint and error to the control and marks it invalid", () => {
    const markup = html(h(Field, { id: "amount", label: "金額", hint: "円で入力します", error: "金額を入力してください", required: true }, createElement(Input, { name: "amount", inputMode: "numeric" })));
    expect(attr(markup, "label", "for")).toBe("amount");
    expect(attr(markup, "input", "id")).toBe("amount");
    expect(attr(markup, "input", "aria-describedby")).toBe("amount-error amount-hint");
    expect(attr(markup, "input", "aria-invalid")).toBe("true");
    expect(markup).toMatch(/<input[^>]*\srequired=""/);
    expect(markup).toContain('<p id="amount-hint" class="lp2-hint">円で入力します</p>');
    // The error is announced and carries the 「!」 mark (.lp2-error::before), not color alone.
    expect(markup).toContain('<p id="amount-error" class="lp2-error" role="alert">金額を入力してください</p>');
    expect(markup).toContain('<span class="lp2-required">（必須）</span>');
    // The hint sits above the control (autofill popups cover what is below).
    expect(markup.indexOf("amount-hint\" class")).toBeLessThan(markup.indexOf("<input"));
  });
  it("clears aria-invalid and the error link once the error is gone, and merges the control's own describedby", () => {
    const markup = html(h(Field, { id: "memo", label: "メモ", hint: "任意" }, createElement(Textarea, { "aria-describedby": "memo-count" })));
    expect(attr(markup, "textarea", "aria-describedby")).toBe("memo-hint memo-count");
    expect(markup).not.toContain("aria-invalid");
    expect(markup).not.toContain("role=\"alert\"");
    expect(fieldIds("x", {})).toEqual({ hintId: undefined, errorId: undefined, describedBy: undefined });
    expect(describedBy(undefined, "", "a b", "b", null)).toBe("a b");
  });
  it("generates a matching id when none is given and passes the disabled state to the control", () => {
    const markup = html(h(Field, { label: "区分", disabled: true }, createElement(Select, null, createElement("option", { value: "a" }, "A"))));
    const id = attr(markup, "select", "id");
    expect(id).toBeTruthy();
    expect(attr(markup, "label", "for")).toBe(id);
    expect(markup).toMatch(/<select[^>]*\sdisabled=""/);
    expect(markup).toContain('data-disabled=""');
    expect(attr(markup, "select", "class")).toBe("lp2-control");
  });
});

describe("Tabs", () => {
  const disabled = (...flags: boolean[]) => flags;
  it("moves with ArrowLeft/ArrowRight (wrapping), Home and End, skipping disabled tabs", () => {
    const open = disabled(false, false, false, false);
    expect(tabTargetIndex("ArrowRight", 0, open)).toBe(1);
    expect(tabTargetIndex("ArrowRight", 3, open)).toBe(0);
    expect(tabTargetIndex("ArrowLeft", 0, open)).toBe(3);
    expect(tabTargetIndex("Home", 2, open)).toBe(0);
    expect(tabTargetIndex("End", 0, open)).toBe(3);
    const gaps = disabled(true, false, true, false);
    expect(tabTargetIndex("ArrowRight", 1, gaps)).toBe(3);
    expect(tabTargetIndex("ArrowRight", 3, gaps)).toBe(1);
    expect(tabTargetIndex("ArrowLeft", 1, gaps)).toBe(3);
    expect(tabTargetIndex("Home", 3, gaps)).toBe(1);
    expect(tabTargetIndex("End", 1, disabled(false, false, true))).toBe(1);
  });
  it("ignores other keys and lists with nothing to move to", () => {
    expect(tabTargetIndex("ArrowDown", 0, [false, false])).toBeNull();
    expect(tabTargetIndex("Enter", 0, [false, false])).toBeNull();
    expect(tabTargetIndex("ArrowRight", 0, [])).toBeNull();
    expect(tabTargetIndex("ArrowRight", 0, [true, true])).toBeNull();
  });
  it("selects the requested enabled tab, else the first enabled one", () => {
    const items = [{ id: "a", disabled: true }, { id: "b" }, { id: "c" }];
    expect(selectedTabIndex(items, "c")).toBe(2);
    expect(selectedTabIndex(items, "a")).toBe(1);
    expect(selectedTabIndex(items, undefined)).toBe(1);
    expect(selectedTabIndex([{ id: "a", disabled: true }], "a")).toBe(-1);
  });
  it("renders a named tablist with one tab in the Tab order and only the selected panel shown", () => {
    const markup = html(createElement(Tabs, {
      label: "表示の切り替え", defaultSelectedId: "week",
      items: [
        { id: "day", label: "日", panel: "日の内容" },
        { id: "week", label: "週", panel: "週の内容" },
        { id: "month", label: "月", panel: "月の内容", disabled: true },
      ],
    }));
    expect(markup).toMatch(/<div role="tablist" aria-label="表示の切り替え" aria-orientation="horizontal" class="lp2-tablist">/);
    const tabs = [...markup.matchAll(/<button\b[^>]*role="tab"[^>]*>/g)].map(match => match[0]);
    expect(tabs).toHaveLength(3);
    expect(tabs.map(tab => tab.match(/aria-selected="(\w+)"/)?.[1])).toEqual(["false", "true", "false"]);
    expect(tabs.map(tab => tab.match(/tabindex="(-?\d)"/)?.[1])).toEqual(["-1", "0", "-1"]);
    expect(tabs.every(tab => tab.includes('type="button"') && !tab.includes("aria-controls"))).toBe(true);
    expect(tabs[2]).toContain('aria-disabled="true"');
    const panels = [...markup.matchAll(/<div role="tabpanel"[^>]*>/g)].map(match => match[0]);
    expect(panels.map(panel => panel.includes('hidden=""'))).toEqual([true, false, true]);
    // Each panel is named by its own tab.
    const tabIds = tabs.map(tab => tab.match(/\sid="([^"]+)"/)?.[1]);
    expect(panels.map(panel => panel.match(/aria-labelledby="([^"]+)"/)?.[1])).toEqual(tabIds);
    expect(panels[1]).toContain('tabindex="0"');
  });
  it("places the tablist with the screen's class and leaves a panel that starts with a form out of the Tab order", () => {
    const markup = html(createElement(Tabs, { label: "表示するもの", selectedId: "b", tablistClassName: "lp2-plan-tabs", panelFocusable: false, className: "lp2-stack-loose",
      items: [{ id: "a", label: "タスク", panel: "a" }, { id: "b", label: "繰返し", panel: "b" }] }));
    expect(markup.startsWith('<div class="lp2-stack lp2-stack-loose">')).toBe(true);
    expect(markup).toContain('class="lp2-tablist lp2-plan-tabs"');
    expect(markup).not.toMatch(/role="tabpanel"[^>]*tabindex/);
  });
});

describe("Dialog", () => {
  it("is a native dialog named by its title and description, without role, aria-modal or the open attribute", () => {
    const markup = html(createElement(Dialog, { open: false, onClose: noop, title: "記録を削除しますか？", description: "削除すると元に戻せません。", closedBy: "any", footer: "操作" }, "本文"));
    expect(markup.startsWith("<dialog")).toBe(true);
    const dialog = markup.match(/<dialog\b[^>]*>/)![0];
    expect(dialog).not.toMatch(/\srole=|aria-modal|\sopen=/);
    expect(dialog).toContain('closedby="any"');
    const titleId = attr(markup, "h2", "id");
    const descriptionId = attr(markup, "p", "id");
    expect(attr(markup, "dialog", "aria-labelledby")).toBe(titleId);
    expect(attr(markup, "dialog", "aria-describedby")).toBe(descriptionId);
    expect(markup).toContain('<button type="button" class="lp2-button lp2-quiet lp2-button-sm">閉じる</button>');
    expect(markup).toContain('<div class="lp2-dialog-foot">操作</div>');
    const plain = html(createElement(Dialog, { open: false, onClose: noop, title: "確認", hideCloseButton: true }));
    expect(plain).not.toContain("aria-describedby");
    expect(plain).not.toContain("<button");
    expect(attr(html(createElement(Dialog, { open: false, onClose: noop, title: "記録を追加", testId: "quick-add", className: "lp2-quick-sheet" })), "dialog", "data-testid")).toBe("quick-add");
  });
  it("returns focus to the opener only when focus was dropped on the body or left inside the dialog", () => {
    const focused: string[] = [];
    const element = (name: string, isConnected = true) => ({ isConnected, focus: () => { focused.push(name); } });
    const opener = element("opener"), body = {}, inside = {}, elsewhere = element("elsewhere");
    const insideDialog = (node: unknown) => node === inside;
    expect(focusReturnTarget(opener, body, body, insideDialog)).toBe(opener);
    expect(focusReturnTarget(opener, null, body, insideDialog)).toBe(opener);
    expect(focusReturnTarget(opener, inside, body, insideDialog)).toBe(opener);
    // Already back on the opener (the browser's own return), or moved on purpose elsewhere: leave it.
    expect(focusReturnTarget(opener, opener, body, insideDialog)).toBeNull();
    expect(focusReturnTarget(opener, elsewhere, body, insideDialog)).toBeNull();
    // An opener that left the page, or none recorded.
    expect(focusReturnTarget(element("gone", false), body, body, insideDialog)).toBeNull();
    expect(focusReturnTarget(null, body, body, insideDialog)).toBeNull();
    expect(focused).toEqual([]);
  });
});

describe("Card", () => {
  it("names a section by its title and renders the header and footer slots", () => {
    const markup = html(createElement(Card, { title: "今日の記録", headingLevel: 3, actions: "編集", footer: "合計", tone: "attention" }, "本文"));
    expect(markup).toMatch(/^<section class="lp2-card lp2-panel-attention" aria-labelledby="([^"]+)"><div class="lp2-card-head"><h3 id="\1">今日の記録<\/h3><div class="lp2-actions">編集<\/div><\/div>本文<div class="lp2-card-foot">合計<\/div><\/section>$/);
    expect(html(createElement(Card, { as: "div" }, "x"))).toBe('<div class="lp2-card">x</div>');
  });
});

describe("StatusBadge and Notification", () => {
  it("gives every status tone its own mark beside the text, so tone is never color alone", () => {
    const tones = Object.keys(statusTones) as StatusTone[];
    expect(tones).toEqual(["neutral", "info", "success", "warning", "danger"]);
    expect(new Set(tones.map(tone => statusTones[tone].mark)).size).toBe(tones.length);
    for (const tone of tones) {
      const markup = html(h(StatusBadge, { tone }, "状態の文字"));
      expect(markup).toContain(`<span class="lp2-badge-mark" aria-hidden="true">${statusTones[tone].mark}</span>`);
      expect(markup).toContain("<span>状態の文字</span>");
      expect(markup).toContain(statusTones[tone].className);
    }
    expect(html(h(StatusBadge, { tone: "warning", announceTone: true }, "期限切れ"))).toContain('<span class="lp2-visually-hidden">注意：</span>');
  });
  it("uses status for info and success and alert for warning and error, with a mark and a spoken tone word", () => {
    const roles = (Object.keys(notificationTones) as NotificationTone[]).map(tone => [tone, notificationRole(tone)]);
    expect(roles).toEqual([["info", "status"], ["success", "status"], ["warning", "alert"], ["error", "alert"]]);
    const markup = html(h(Notification, { tone: "error", title: "保存できませんでした", action: { label: "再試行", onAction: noop }, onDismiss: noop }, "通信を確認してください。"));
    expect(markup).toContain("lp2-notice lp2-notification lp2-notice-error");
    expect(markup).toContain('<span class="lp2-notification-mark" aria-hidden="true">×</span>');
    // Only the message is the live region: the 再試行 and 閉じる buttons are outside it and not read with it.
    const region = markup.match(/<div role="alert" class="lp2-notification-message">(.*?)<\/div><\/div>/)?.[1] ?? "";
    expect(region).toContain('<span class="lp2-visually-hidden">エラー：</span>');
    expect(region).toContain("保存できませんでした");
    expect(region).not.toContain("<button");
    expect(markup).toContain(">再試行</button>");
    expect(markup).toContain(">閉じる</button>");
    const info = html(createElement(Notification, null, "保存しました"));
    expect(info).toContain('role="status"');
    expect(info).not.toContain("<button");
  });
});

describe("List primitive (#231 B06)", () => {
  it("renders one <li> per item with stable keys, the divided style by default and a worded empty state", () => {
    const rows = [{ id: "a", title: "朝食" }, { id: "b", title: "昼食" }];
    const markup = html(createElement(List<{ id: string; title: string }>, { items: rows, itemKey: row => row.id, renderItem: row => row.title, "aria-label": "食事" }));
    expect(markup).toBe('<ul aria-label="食事" class="lp2-list"><li>朝食</li><li>昼食</li></ul>');
    const plain = html(createElement(List<{ id: string; title: string }>, { items: rows, variant: "plain", className: "lp2-quick-recent", itemClassName: (row: { id: string }) => row.id === "a" ? "first" : undefined, itemKey: (row: { id: string }) => row.id, renderItem: (row: { title: string }) => row.title, "data-testid": "x" } as never));
    expect(plain).toBe('<ul data-testid="x" class="lp2-quick-recent"><li class="first">朝食</li><li>昼食</li></ul>');
    expect(html(createElement(List<{ id: string }>, { items: [], itemKey: row => row.id, renderItem: () => null, empty: createElement("p", { className: "lp2-empty" }, "まだありません。") }))).toBe('<p class="lp2-empty">まだありません。</p>');
    expect(html(createElement(List<{ id: string }>, { items: [], itemKey: row => row.id, renderItem: () => null }))).toBe("");
  });
});
