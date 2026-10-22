/** Navigation metadata only: no raw text, connection credentials, owner IDs or provider details. */
export interface RecordProvenanceView {
  record_id: string;
  sources: { id: string; state: string; raw_available: boolean }[];
  has_more: boolean;
}
