import { DomainError, type NotificationDelivery } from "../contracts/domain";
import type { NotificationOutcome } from "../modules/rules/notifications";

type Env = Record<string, string | undefined>;
export interface MorningSender { send(delivery: NotificationDelivery): Promise<NotificationOutcome>; }
/** Trusted server-only configuration; reject redirects, IP literals and reserved host suffixes. */
export function webhookSender(env: Env = process.env, fetcher: typeof fetch = fetch): MorningSender {
  let target: URL, origin: URL;
  try {
    target = new URL(env.LIFEPILOT_NOTIFICATION_WEBHOOK_URL ?? "");
    origin = new URL(env.LIFEPILOT_APP_ORIGIN ?? "");
  } catch { throw new DomainError("notification_setup", "Webhook接続先とアプリURLをサーバーに設定してください。", 503); }
  const host = target.hostname.toLowerCase();
  if (target.protocol !== "https:" || target.username || target.password || target.hash ||
      !host.includes(".") || /^\d|[:\[\]]/.test(host) || /(^|\.)(localhost|local|internal|test|invalid)$/.test(host) ||
      origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/") {
    throw new DomainError("notification_setup", "Webhookには公開HTTPS URL、アプリURLにはHTTPSのオリジンを設定してください。", 503);
  }
  const seconds = Number(env.LIFEPILOT_NOTIFICATION_TIMEOUT_SECONDS ?? 10);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 30) throw new DomainError("notification_setup", "通知の制限時間は1〜30秒で設定してください。", 503);
  return { async send(delivery) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), seconds * 1000);
    try {
      const response = await fetcher(target, { method: "POST", redirect: "error", signal: controller.signal,
        headers: { "Content-Type": "application/json", "Idempotency-Key": delivery.id },
        body: JSON.stringify({ event: "lifepilot.morning", delivery_id: delivery.id, date: delivery.count_local_date,
          counts: delivery.counts, url: origin.origin, text: `今日 ${delivery.counts.today}件・期限超過 ${delivery.counts.overdue}件・持ち越し ${delivery.counts.carryover}件・未整理 ${delivery.counts.inbox}件` }) });
      await response.body?.cancel();
      const rejected=response.status>=400&&response.status<500&&![408,429].includes(response.status);
      return { state: response.ok ? "sent" : rejected ? "failed" : "unknown", at: new Date(), detail: response.ok
        ? "Webhook送信先が受け付けました。端末到達は別途確認してください。"
        : rejected ? "送信先が受付を拒否しました。設定を確認してください。自動再送は行いません。"
        : "送信先での処理を確認できません。自動再送は行いません。" };
    } catch(error) {
      const code=(error as {cause?:{code?:string};code?:string})?.cause?.code??(error as {code?:string})?.code;
      const preconnect=!!code&&["ENOTFOUND","EAI_AGAIN","ECONNREFUSED","ERR_TLS_CERT_ALTNAME_INVALID","CERT_HAS_EXPIRED","DEPTH_ZERO_SELF_SIGNED_CERT","UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code);
      return { state: preconnect?"failed":"unknown", at: new Date(), detail: preconnect?"接続先へ到達する前に失敗しました。設定を確認してください。自動再送は行いません。":"送信結果が不明です。自動再送は行いません。" };
    }
    finally { clearTimeout(timer); }
  } };
}
