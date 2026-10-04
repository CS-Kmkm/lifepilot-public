import { timingSafeEqual } from "node:crypto";
import { DomainError } from "@/contracts/domain";
import { getStore } from "./database/store";
import type { StateStore } from "@/contracts/ports";
import { prepareMorningNotification, finishMorningNotification, syncRoutines } from "@/modules/rules";

export function requireJobSecret(request: Request): void {
  const secret=process.env.LIFEPILOT_JOB_SECRET;
  const supplied=request.headers.get("authorization")?.replace(/^Bearer /,"")??"";
  if (!secret || secret.length<32) throw new DomainError("JOB_DISABLED","朝の処理用の資格情報が未設定です。",503);
  const a=Buffer.from(secret),b=Buffer.from(supplied);
  if (a.length!==b.length||!timingSafeEqual(a,b)) throw new DomainError("UNAUTHENTICATED","認証が必要です。",401);
}

/** Only the local preview sink is currently adopted. No external provider is invoked. */
export async function runMorningJob(now: Date, store: StateStore = getStore()) {
  const owner="lifepilot-owner";
  const prepared=await store.transact(owner,state=>{
    if(state.notification_settings.channel!=="local_preview")throw new DomainError("PROVIDER_NOT_SELECTED","外部通知の経路は選定・確認後に有効化できます。",409);
    const previous = JSON.stringify(state.tasks);
    syncRoutines(state, now);
    if (previous !== JSON.stringify(state.tasks)) state.revision++;
    const delivery=prepareMorningNotification(state,now);
    if(!delivery)return null;
    const index=state.notification_deliveries.findIndex(d=>d.id===delivery.id);
    if(index>=0)state.notification_deliveries[index]=delivery;else state.notification_deliveries.push(delivery);
    state.revision++;return structuredClone(delivery);
  });
  if (!prepared || prepared.state==="skipped_empty")return {delivery:prepared,mode:"local_preview"};
  // Acquisition above was committed first. A crash now leaves pending and suppresses retry.
  return store.transact(owner,state=>{
    const finished=finishMorningNotification(state,prepared.id,{state:"sent",at:now,detail:"ローカルの朝一覧を作成しました。端末への外部通知は未設定です。"});
    const index=state.notification_deliveries.findIndex(d=>d.id===prepared.id);state.notification_deliveries[index]=finished;state.revision++;
    return {delivery:finished,mode:"local_preview"};
  });
}
