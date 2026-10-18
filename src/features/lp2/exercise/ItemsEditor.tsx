"use client";

import { Field } from "../fields";
import { emptyItem, maximumItems, type ItemDraft, type ItemErrors, type ItemField } from "./exerciseApi";
import { focusLater } from "./parts";

const figures: { field: "sets" | "reps" | "distance" | "load"; label: string; mode: "numeric" | "decimal" }[] = [
  { field: "sets", label: "セット数（任意）", mode: "numeric" },
  { field: "reps", label: "回数（任意）", mode: "numeric" },
  { field: "distance", label: "距離（m・任意）", mode: "decimal" },
  { field: "load", label: "負荷（kg・任意）", mode: "decimal" },
];

/**
 * Ordered items of a menu or an entry, 1..50. Numbers are typed as text and checked exactly (no
 * rounding); an empty number is "not recorded", never 0. Rows are reordered with buttons, and focus
 * follows the moved row, so the whole editor works by keyboard.
 */
export function ItemsEditor({ id, items, onChange, errors, message, disabled }: {
  id: string; items: ItemDraft[]; onChange(next: ItemDraft[]): void; errors: ItemErrors; message: string | null; disabled?: boolean;
}) {
  const cell = (index: number, field: ItemField) => `${id}-${index + 1}-${field}`;
  const set = (index: number, patch: Partial<ItemDraft>) => onChange(items.map((item, at) => at === index ? { ...item, ...patch } : item));
  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
    // Focus stays on the same button of the moved row, or its other move button at an edge.
    const atEdge = delta < 0 ? target === 0 : target === items.length - 1;
    focusLater(`${id}-${target + 1}-${(delta < 0) !== atEdge ? "up" : "down"}`);
  };
  const remove = (index: number) => {
    onChange(items.filter((_, at) => at !== index));
    focusLater(cell(Math.min(index, items.length - 2), "name"));
  };
  const add = () => { onChange([...items, emptyItem()]); focusLater(cell(items.length, "name")); };
  return (
    <fieldset className="lp2-fieldset lp2-stack" disabled={disabled}>
      <legend>種目（上から順に・{maximumItems}件まで）</legend>
      <p className="lp2-hint">数値は分かるものだけ入力します。空欄は「記録なし」として残し、0とはみなしません。自重などで負荷が0kgなら0と入力してください。距離と負荷は小数第3位まで記録できます。</p>
      {message && <p id={`${id}-message`} tabIndex={-1} className="lp2-error" role="alert">{message}</p>}
      <ol className="lp2-exercise-items">
        {items.map((item, index) => {
          const error = errors[item.key] ?? {};
          const control = (field: ItemField) => ({ id: cell(index, field), "aria-invalid": !!error[field], "aria-describedby": error[field] ? `${cell(index, field)}-error` : undefined });
          return (
            <li key={item.key}>
              <fieldset className="lp2-fieldset lp2-exercise-item" data-testid="exercise-item-input">
                <legend>種目{index + 1}</legend>
                <Field id={cell(index, "name")} label="種目名" error={error.name}>
                  <input {...control("name")} type="text" required maxLength={500} autoComplete="off" value={item.name} onChange={event => set(index, { name: event.target.value })} />
                </Field>
                <div className="lp2-exercise-figures">
                  {figures.map(({ field, label, mode }) => (
                    <Field key={field} id={cell(index, field)} label={label} error={error[field]}>
                      <input {...control(field)} type="text" inputMode={mode} autoComplete="off" spellCheck={false} value={item[field]}
                        onChange={event => set(index, { [field]: event.target.value } as Partial<ItemDraft>)} />
                    </Field>
                  ))}
                </div>
                <Field id={cell(index, "note")} label="種目のメモ（任意）" error={error.note}>
                  <input {...control("note")} type="text" maxLength={1000} autoComplete="off" value={item.note} onChange={event => set(index, { note: event.target.value })} />
                </Field>
                <div className="lp2-actions">
                  <button type="button" id={`${id}-${index + 1}-up`} className="lp2-button lp2-quiet" onClick={() => move(index, -1)} disabled={index === 0} aria-label={`種目${index + 1}を上へ`}>上へ</button>
                  <button type="button" id={`${id}-${index + 1}-down`} className="lp2-button lp2-quiet" onClick={() => move(index, 1)} disabled={index === items.length - 1} aria-label={`種目${index + 1}を下へ`}>下へ</button>
                  <button type="button" className="lp2-button lp2-quiet lp2-danger" onClick={() => remove(index)} disabled={items.length === 1} aria-label={`種目${index + 1}を削除`}>削除</button>
                </div>
              </fieldset>
            </li>
          );
        })}
      </ol>
      <div className="lp2-actions">
        <button type="button" id={`${id}-add`} className="lp2-button" onClick={add} disabled={items.length >= maximumItems}>種目を追加</button>
        <span className="lp2-hint">{items.length}/{maximumItems}件</span>
      </div>
    </fieldset>
  );
}
