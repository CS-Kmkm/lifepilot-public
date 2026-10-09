import type { AppState } from "./domain";
/** Receipt image bytes, stored outside the per-owner state row so routine reads and writes never copy them. */
export interface ReceiptOriginalBlob { sha256: string; mime: string; bytes: Uint8Array; }
/**
 * Original storage inside one state transaction. Originals no longer referenced by state.receipts
 * are removed when the transaction commits a changed state, so deletion, clear and restore stay consistent.
 */
export interface StateTransaction {
  putOriginal(blob: ReceiptOriginalBlob): Promise<void>;
  readOriginals(sha256s: string[]): Promise<Map<string, ReceiptOriginalBlob>>;
}
export interface StateStore {
  read(ownerId: string): Promise<AppState>;
  transact<T>(ownerId: string, work: (state: AppState, tx: StateTransaction) => Promise<T> | T): Promise<T>;
  readOriginals(ownerId: string, sha256s: string[]): Promise<Map<string, ReceiptOriginalBlob>>;
  close(): Promise<void>;
}
