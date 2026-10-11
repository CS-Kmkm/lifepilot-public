import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../contracts/domain";
import type { StateStore } from "../contracts/ports";
import { RECEIPT_MIME_TYPES, emptyReceiptDraft, receiptDraftSchema, receiptHistory, receiptSummary, type Receipt, type ReceiptProvider } from "../contracts/receipts";
import { receiptOriginalDigest, validateReceipts, validateReceiptStorage } from "../modules/application/receipts";
import { ensureLifestyle } from "../modules/application/lifestyle";
import { uuid, version } from "../modules/application/validation";
import { createReceiptAnalyzer, MAX_RECEIPT_TIMEOUT_MS, type ReceiptAnalyzer } from "./receipt-providers";

const uploadSchema = z.object({ operation_key: uuid, expected_revision: version, name: z.string().min(1).max(200), mime: z.enum(RECEIPT_MIME_TYPES) }).strict();
const analyzeSchema = z.object({ id: uuid, receipt_version: version, provider: z.enum(["local", "codex"]), external_consent: z.boolean() }).strict();
const cancelSchema = z.object({ id: uuid, receipt_version: version, job_id: uuid }).strict();
// Shared across route-handler service instances; persistent job identity remains authoritative.
const activeJobs = new Map<string, AbortController>();
function parsed<T>(schema: z.ZodType<T>, value: unknown): T { const result = schema.safeParse(value); if (!result.success) throw new DomainError("invalid_input", "レシートの入力を確認してください。"); return result.data; }
export interface ReceiptUpload { operation_key: unknown; expected_revision: unknown; name: unknown; mime: unknown; bytes: Uint8Array; }
export class ReceiptService {
  constructor(private readonly store: StateStore, private readonly analyzer = createReceiptAnalyzer) {}
  async upload(owner: string, value: ReceiptUpload, now: Date) {
    const { bytes, ...fields } = value;
    const input = parsed(uploadSchema, fields);
    // Hash and type-check once on entry; routine reads never re-validate stored bytes.
    const sha256 = receiptOriginalDigest(bytes, input.mime);
    return this.store.transact(owner, async (state, tx) => {
      ensureLifestyle(state); state.receipts ??= [];
      if (input.expected_revision < state.data_reset_revision! || input.expected_revision > state.revision || state.deleted_ids.includes(input.operation_key))
        throw new DomainError("version_conflict", "復元・削除後の最新の内容を取得してください。", 409);
      const sameKey = state.receipts.find(r => r.id === input.operation_key);
      if (sameKey && sameKey.original.sha256 !== sha256) throw new DomainError("idempotency_conflict", "同じ操作キーで違う画像は保存できません。", 409);
      const existing = state.receipts.find(r => r.original.sha256 === sha256);
      if (existing) return { receipt: receiptSummary(existing), duplicate: true, revision: state.revision };
      const domainCollections = [state.inbox, state.tasks, state.routines, state.procedures ?? [], state.calendar_blocks, state.proposals, state.reflections];
      const lifestyleCollections = Object.values(state.lifestyle).filter(Array.isArray) as { id?: string }[][];
      if ([...domainCollections, ...lifestyleCollections].some(items => items.some(e => e.id === input.operation_key))) throw new DomainError("idempotency_conflict", "操作キーを再作成してください。", 409);
      const receipt: Receipt = { id: input.operation_key, version: 1, original: { name: input.name, mime: input.mime, sha256, size: bytes.length }, created_at: now.toISOString(), status: "draft", draft: emptyReceiptDraft(), extracted: null, attempts: 0, error: null, job: null, expense_ids: [], history: [] };
      state.receipts.push(receipt); validateReceipts(state.receipts);
      await tx.putOriginal({ sha256, mime: input.mime, bytes });
      state.revision++;
      return { receipt: receiptSummary(receipt), duplicate: false, revision: state.revision };
    });
  }
  async analyze(owner: string, value: unknown, now: Date) {
    const input = parsed(analyzeSchema, value);
    if (input.provider === "codex" && !input.external_consent) throw new DomainError("receipt_consent", "画像をOpenAIへ送信することを確認してください。");
    const analyzer: ReceiptAnalyzer = this.analyzer(input.provider);
    const jobId = randomUUID();
    const claim = await this.store.transact(owner, async (state, tx) => {
      ensureLifestyle(state);
      const receipt = state.receipts?.find(r => r.id === input.id);
      if (!receipt) throw new DomainError("not_found", "レシートが見つかりません。", 404);
      if (receipt.version !== input.receipt_version) throw new DomainError("version_conflict", "最新のレシートを取得してください。", 409);
      if (receipt.status === "recorded") throw new DomainError("receipt_recorded", "登録済みです。", 409);
      // A job older than its own analyzer's deadline (including queueing) can no longer deliver a result.
      // The running job may use another provider than this request, e.g. a slow local job re-requested via Codex.
      if (receipt.job && now.valueOf() - Date.parse(receipt.job.started_at) < this.timeoutOf(receipt.job.provider, analyzer) + 30_000) throw new DomainError("receipt_processing", "解析中です。最新の状態を取得するか、手入力で下書きを保存してください。", 409);
      if (receipt.attempts >= 3) throw new DomainError("receipt_attempts", "この画像の解析は3回までです。手入力で記録できます。", 429);
      const original = (await tx.readOriginals([receipt.original.sha256])).get(receipt.original.sha256);
      if (!original) throw new DomainError("not_found", "レシート原本が見つかりません。", 404);
      if (receipt.job) activeJobs.get(receipt.job.id)?.abort();
      receipt.job = { id: jobId, started_at: now.toISOString(), provider: analyzer.provider, model: analyzer.model, phase: "queued" };
      receipt.status = "processing"; receipt.error = null; receipt.attempts++; receipt.version++; state.revision++;
      return { original, reset: state.data_reset_revision };
    });
    const controller = new AbortController(); activeJobs.set(jobId, controller);
    // Application commands and backup restoration also invalidate jobs. Stop their inference promptly.
    let checking = false;
    const watcher = setInterval(async () => {
      if (checking) return; checking = true;
      try {
        const state = await this.store.read(owner);
        if (state.data_reset_revision !== claim.reset || state.receipts?.find(r => r.id === input.id)?.job?.id !== jobId) controller.abort();
      } catch { controller.abort(); } finally { checking = false; }
    }, 500);
    const progress = async (phase: "queued" | "generating") => this.store.transact(owner, state => {
      const receipt = state.receipts?.find(r => r.id === input.id);
      if (!receipt || receipt.job?.id !== jobId || state.data_reset_revision !== claim.reset) { controller.abort(); return; }
      // Phase is observational metadata: updating it must not invalidate the editable draft's version.
      if (receipt.job.phase !== phase) receipt.job.phase = phase;
    });
    let draft = null, error: string | null = null;
    try { draft = receiptDraftSchema.parse(await analyzer.extract(claim.original, { signal: controller.signal, onProgress: progress })); }
    catch (cause) { error = cause instanceof DomainError ? cause.message : "解析できませんでした。接続・利用枠を確認して再試行するか、手入力で記録できます。"; }
    finally { clearInterval(watcher); activeJobs.delete(jobId); }
    return this.store.transact(owner, state => {
      const receipt = state.receipts?.find(r => r.id === input.id);
      if (!receipt || receipt.job?.id !== jobId || state.data_reset_revision !== claim.reset)
        return { discarded: true, message: "編集・削除・復元後のため、古い解析結果は反映していません。" };
      if (draft) {
        const next = structuredClone(receipt);
        receiptHistory(next, "analyzed", new Date());
        next.extracted = structuredClone(draft); next.draft = draft;
        try { validateReceiptStorage(state.receipts!.map(r => r.id === next.id ? next : r)); Object.assign(receipt, next); }
        catch (cause) { if (!(cause instanceof DomainError)) throw cause; error = cause.message; }
      }
      receipt.job = null; receipt.error = error; receipt.status = error ? "failed" : "draft"; receipt.version++; state.revision++;
      return { discarded: false, receipt: receiptSummary(receipt), revision: state.revision };
    });
  }
  async progress(owner: string, id: string) {
    if (!uuid.safeParse(id).success) throw new DomainError("not_found", "レシートが見つかりません。", 404);
    const state = await this.store.read(owner), receipt = state.receipts?.find(r => r.id === id);
    if (!receipt) throw new DomainError("not_found", "レシートが見つかりません。", 404);
    return { receipt: receiptSummary(receipt), revision: state.revision };
  }
  async cancel(owner: string, value: unknown) {
    const input = parsed(cancelSchema, value);
    const result = await this.store.transact(owner, state => {
      const receipt = state.receipts?.find(r => r.id === input.id);
      if (!receipt) throw new DomainError("not_found", "レシートが見つかりません。", 404);
      if (receipt.version !== input.receipt_version || receipt.job?.id !== input.job_id)
        throw new DomainError("version_conflict", "最新の解析状態を取得してください。", 409);
      receipt.job = null; receipt.status = "draft"; receipt.error = null; receipt.version++; state.revision++;
      return { receipt: receiptSummary(receipt), revision: state.revision };
    });
    activeJobs.get(input.job_id)?.abort();
    return result;
  }
  /** Deadline of a provider's job; if that provider cannot be configured now, the longest possible deadline. */
  private timeoutOf(provider: ReceiptProvider, current: ReceiptAnalyzer): number {
    if (provider === current.provider) return current.timeoutMs;
    try { return this.analyzer(provider).timeoutMs; } catch { return MAX_RECEIPT_TIMEOUT_MS; }
  }
  /** Reads one original from original storage; the state row only locates it. Bytes were verified when stored. */
  async original(owner: string, id: string) {
    if (!uuid.safeParse(id).success) throw new DomainError("not_found", "画像が見つかりません。", 404);
    const receipt = (await this.store.read(owner)).receipts?.find(r => r.id === id);
    if (!receipt) throw new DomainError("not_found", "画像が見つかりません。", 404);
    const blob = (await this.store.readOriginals(owner, [receipt.original.sha256])).get(receipt.original.sha256);
    if (!blob) throw new DomainError("not_found", "画像が見つかりません。", 404);
    return { bytes: blob.bytes, mime: receipt.original.mime };
  }
}
