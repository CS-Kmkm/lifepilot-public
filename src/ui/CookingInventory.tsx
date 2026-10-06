"use client";

import { useState, type ReactNode } from "react";
import type { AppSnapshot } from "../contracts/domain";
import { isActiveProduct, stockDescription, type Cooking, type Lifestyle } from "../contracts/lifestyle";
import type { LifeCommand } from "./LifestylePages";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="lp-field"><span>{label}</span>{children}</label>;
}

function CookingForm({ preparation, life, today, disabled, save, cancel }: {
  preparation?: Cooking; life: Lifestyle; today: string; disabled: boolean;
  save: (payload: Record<string, unknown>) => void; cancel: () => void;
}) {
  const product = life.products.find(p => p.id === preparation?.output_id);
  const [title, setTitle] = useState(preparation?.title ?? "");
  const [date, setDate] = useState(preparation?.date ?? today);
  const [quantity, setQuantity] = useState(String(preparation?.quantity ?? 1));
  const [name, setName] = useState(product?.name ?? "");
  const [unit, setUnit] = useState(product?.unit ?? "食");
  const [expiry, setExpiry] = useState(product?.expiry ?? "");
  const [consumption, setConsumption] = useState(preparation?.consumption ?? []);
  const [preserve, setPreserve] = useState(false);
  const ingredients = life.products.filter(p => p.kind !== "prepared" && (isActiveProduct(p) || preparation?.consumption.some(c => c.product_id === p.id)));
  return <form className="lp-form" onSubmit={e => {
    e.preventDefault(); save({ ...(preparation ? { id: preparation.id } : {}), title, date, quantity: Number(quantity), consumption,
      output: { name: name || title, unit, expiry: expiry || null }, preserve_observed_stock: preserve });
  }}><fieldset className="lp-modal-fieldset" disabled={disabled}>
    <div className="lp-form-grid">
      <Field label="調理名"><input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></Field>
      <Field label="調理した日"><input required type="date" max={today} value={date} onChange={e => setDate(e.target.value)} /></Field>
      <Field label="調理済み品の名前（空欄は調理名）"><input maxLength={200} value={name} onChange={e => setName(e.target.value)} /></Field>
      <Field label="出来上がり量"><input required type="number" min="0.001" max="1000000" step="0.001" value={quantity} onChange={e => setQuantity(e.target.value)} /></Field>
      <Field label="出来上がりの単位"><input required maxLength={20} value={unit} onChange={e => setUnit(e.target.value)} /></Field>
      <Field label="調理済み品の確認した期限"><input type="date" value={expiry} onChange={e => setExpiry(e.target.value)} /></Field>
    </div>
    <p className="lp-muted">原材料は商品の単位で入力してください。単位換算はしません。現在量が不明・段階量なら残量を計算せず、不明のまま調理を記録できます。食事実績は別に記録します。</p>
    {consumption.map((c, i) => <div className="lp-form-grid" key={i}>
      <Field label={`調理の原材料${i + 1}`}><select required value={c.product_id} onChange={e => setConsumption(consumption.map((v, n) => n === i ? { ...v, product_id: e.target.value } : v))}>
        <option value="">選択してください</option>{ingredients.filter(p => isActiveProduct(p) || p.id === c.product_id).map(p => <option key={p.id} value={p.id}>{p.name}（{!isActiveProduct(p) ? "使用終了・" : ""}単位 {p.unit}・在庫 {stockDescription(p)}）</option>)}
      </select></Field>
      <Field label={`調理で使った量${i + 1}`}><input required type="number" min="0.001" max="1000000" step="0.001" value={c.quantity} onChange={e => setConsumption(consumption.map((v, n) => n === i ? { ...v, quantity: Number(e.target.value) } : v))} /></Field>
      <button type="button" className="lp-text-button" onClick={() => setConsumption(consumption.filter((_, n) => n !== i))}>原材料{i + 1}を外す</button>
    </div>)}
    <button type="button" className="lp-button small secondary" disabled={!ingredients.some(isActiveProduct) || consumption.length >= 50} onClick={() => setConsumption([...consumption, { product_id: "", quantity: 1 }])}>調理の原材料を追加</button>
    {preparation && <label className="lp-checkbox"><input type="checkbox" checked={preserve} onChange={e => setPreserve(e.target.checked)} />確認済み在庫を保って訂正（後から現在量を確認した商品のみ）</label>}
    <p className="lp-muted">{preparation ? "原材料・出来上がり量の訂正は入出庫履歴に残します。食事の予定・消費や未取消の廃棄がある場合、量と単位は変更できません。" : `原材料の消費と調理済み在庫 ${quantity}${unit}をまとめて保存します。食べた実績・支出は作りません。`}</p>
    <div className="lp-inline-actions"><button className="lp-button">調理を保存</button><button type="button" className="lp-text-button" onClick={cancel}>閉じる</button></div>
  </fieldset></form>;
}

function DeleteCooking({ preparation, disabled, command, revision }: { preparation: Cooking; disabled: boolean; command: LifeCommand; revision: number }) {
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [preserve, setPreserve] = useState(false);
  return askedAt === null ? <button className="lp-text-button" disabled={disabled} onClick={() => setAskedAt(revision)}>調理記録を削除</button> :
    <div className="lp-confirm-inline"><p>記録誤りの訂正として原材料の消費を戻し、調理済み品も削除します。原材料の消費・補償の履歴は残します。実際に料理を捨てた場合は「廃棄を記録」を使ってください。関連する食事・廃棄は先に訂正してください。</p>
      <label className="lp-checkbox"><input type="checkbox" disabled={disabled} checked={preserve} onChange={e => setPreserve(e.target.checked)} />確認済み在庫を保って訂正（後から現在量を確認した商品のみ）</label>
      <button className="lp-button small" disabled={disabled} onClick={() => command("cooking.delete", { id: preparation.id, preserve_observed_stock: preserve }, askedAt)}>確認して削除</button>
      <button className="lp-text-button" disabled={disabled} onClick={() => setAskedAt(null)}>戻る</button>
    </div>;
}

export function CookingInventory({ snapshot, disabled, onCommand }: { snapshot: AppSnapshot; disabled: boolean; onCommand: LifeCommand }) {
  const life = snapshot.state.lifestyle;
  const [editing, setEditing] = useState<Cooking | "new" | null>(null);
  const [revision, setRevision] = useState(snapshot.state.revision);
  return <section className="lp-panel lp-life-panel"><h2>調理・作り置き</h2><p className="lp-muted">調理した量を在庫へ保存し、食べた時は食事画面で調理済み品を選びます。</p>
    <button className="lp-button" disabled={disabled} onClick={() => { setEditing("new"); setRevision(snapshot.state.revision); }}>調理を記録</button>
    {editing && <CookingForm key={`${editing === "new" ? "new" : editing.id}:${revision}`} preparation={editing === "new" ? undefined : editing} life={life} today={snapshot.today.date} disabled={disabled}
      cancel={() => setEditing(null)} save={payload => onCommand("cooking.save", payload, revision, () => setEditing(null))} />}
    {[...(life.cooking ?? [])].reverse().map(p => { const product = life.products.find(item => item.id === p.output_id)!; return <article className="lp-life-row" key={p.id}>
      <h3>{p.title}</h3>{!isActiveProduct(product) && <span className="lp-tag neutral">調理済み品は使用終了（履歴）</span>}<p>{p.date} · 出来上がり {p.quantity}{product.unit} · 現在 {stockDescription(product)}</p>
      <p>原材料：{p.consumption.length ? p.consumption.map(c => { const input = life.products.find(item => item.id === c.product_id)!; return `${input.name} ${c.quantity}${input.unit}`; }).join("、") : "未指定"}</p>
      <div className="lp-inline-actions"><button className="lp-text-button" disabled={disabled} onClick={() => { setEditing(p); setRevision(snapshot.state.revision); }}>調理を訂正</button>
        <DeleteCooking preparation={p} disabled={disabled} command={onCommand} revision={snapshot.state.revision} /></div>
    </article>; })}
  </section>;
}
