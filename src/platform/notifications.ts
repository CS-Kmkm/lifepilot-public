import { createHash, timingSafeEqual } from "node:crypto";
import { DomainError } from "@/contracts/domain";
import { getStore } from "./database/store";
import type { StateStore } from "@/contracts/ports";
import { prepareMorningNotification, finishMorningNotification, syncRoutines } from "@/modules/rules";
import { webhookSender, type MorningSender } from "./notification-webhook";

/** POST callers use LIFEPILOT_JOB_SECRET; Vercel Cron (GET) may also send CRON_SECRET. Every configured name must hold ≥32 chars. */
export function requireJobSecret(request: Request, names: readonly string[] = ["LIFEPILOT_JOB_SECRET"]): void {
  const secrets=names.map(name=>process.env[name]).filter((value):value is string=>!!value);
  const supplied=request.headers.get("authorization")?.replace(/^Bearer /,"")??"";
  if (!secrets.length || secrets.some(secret=>secret.length<32)) throw new DomainError("JOB_DISABLED","朝の処理用の資格情報が未設定です。",503);
  // Equal-length digests keep the comparison constant-time; every candidate is checked to avoid revealing which matched.
  const digest=(value:string)=>createHash("sha256").update(value).digest(),b=digest(supplied);
  if (!secrets.map(secret=>timingSafeEqual(digest(secret),b)).includes(true)) throw new DomainError("UNAUTHENTICATED","認証が必要です。",401);
}

export async function runMorningJob(now: Date, store: StateStore = getStore(), sender?: MorningSender) {
  const owner="lifepilot-owner";
  let mode: "local_preview" | "webhook" = "local_preview";
  let external: MorningSender | undefined;
  const prepared=await store.transact(owner,state=>{
    mode = state.notification_settings.channel;
    const previous = JSON.stringify(state.tasks);
    syncRoutines(state, now);
    if (previous !== JSON.stringify(state.tasks)) state.revision++;
    if(mode==="webhook"&&state.notification_deliveries.some(d=>d.state==="failed"&&Date.parse(d.slot_start)<=now.getTime()&&now.getTime()<Date.parse(d.slot_end)))return null;
    const delivery=prepareMorningNotification(state,now);
    if(!delivery)return null;
    if (mode === "webhook" && delivery.state === "pending") {
      try {external = sender ?? webhookSender();}
      catch {delivery.state="failed";delivery.detail="Webhookのサーバー設定が未完了です。送信は開始していません。設定を確認してください。";}
    }
    const index=state.notification_deliveries.findIndex(d=>d.id===delivery.id);
    if(index>=0)state.notification_deliveries[index]=delivery;else state.notification_deliveries.push(delivery);
    state.revision++;return structuredClone(delivery);
  });
  if (!prepared || prepared.state==="skipped_empty" || prepared.state==="failed")return {delivery:prepared,mode};
  // Acquisition above was committed first. A crash now leaves pending and suppresses retry.
  const permitted = await store.transact(owner, state => state.notification_settings.enabled && state.notification_settings.channel === mode &&
    state.suppress_notifications_on !== prepared.count_local_date && state.notification_deliveries.some(d => d.id === prepared.id && d.state === "pending"));
  if (!permitted) return { delivery: prepared, mode };
  const outcome = external ? await external.send(prepared) : {state:"sent" as const,at:now,detail:"ローカルの朝一覧を作成しました。端末への外部通知は未設定です。"};
  return store.transact(owner,state=>{
    if (!state.notification_deliveries.some(d => d.id === prepared.id && d.state === "pending")) return {delivery:null,mode};
    const finished=finishMorningNotification(state,prepared.id,outcome);
    const index=state.notification_deliveries.findIndex(d=>d.id===prepared.id);state.notification_deliveries[index]=finished;state.revision++;
    return {delivery:finished,mode};
  });
}
