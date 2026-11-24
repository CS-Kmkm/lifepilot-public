import { z } from "zod";

/**
 * #229 A06: typed failures of a model inference, as an API or screen returns them. The evaluation adapters
 * (scripts/eval/adapters/contract.mjs) use the same kinds; a test keeps the two lists equal. Nothing in Phase 1 calls a
 * model from the app: this is the contract a later route returns, so a failure is never shown as an empty success.
 */
export const inferenceErrorKinds = ["unconfigured", "refused", "timeout", "schema_error", "rate_limited", "cancelled", "stale", "unavailable"] as const;
export type InferenceErrorKind = (typeof inferenceErrorKinds)[number];

/** What the person reads. None of them claims a result exists; manual entry always remains possible. */
export const inferenceErrorMessages: Record<InferenceErrorKind, string> = {
  unconfigured: "AIの接続先が設定されていません。手で記録できます。",
  refused: "AIが応答を断りました。手で記録できます。",
  timeout: "AIの応答が時間内に届きませんでした。もう一度試すか、手で記録してください。",
  schema_error: "AIの応答を読み取れませんでした。結果は使っていません。",
  rate_limited: "AIの利用回数の上限に達しました。時間をおいて試してください。",
  cancelled: "取り消しました。",
  stale: "元の記録が変わったため、この応答は使いません。",
  unavailable: "AIに接続できませんでした。手で記録できます。",
};

/** Kinds worth trying again later (the caller decides; nothing retries without limit). */
export const retryableInferenceErrors: readonly InferenceErrorKind[] = ["timeout", "rate_limited", "unavailable"];

export const inferenceErrorPayload = z.strictObject({
  kind: z.enum(inferenceErrorKinds),
  message: z.string().min(1).max(500),
  retryable: z.boolean(),
});
export type InferenceErrorPayload = z.infer<typeof inferenceErrorPayload>;

export function inferenceError(kind: InferenceErrorKind): InferenceErrorPayload {
  return { kind, message: inferenceErrorMessages[kind], retryable: retryableInferenceErrors.includes(kind) };
}
