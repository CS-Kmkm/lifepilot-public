import type { RecordProvenanceView } from "../contracts/lp2-provenance";
import { fail, parse, uuid } from "./kernel";
import type { Lp2Store } from "./types";

/** Sources of the displayed fact, including payments posted against a transaction or purchase.
 * Reviewed links are navigation evidence, not a change to the fact's original source FK.
 */
export async function readRecordProvenance(store: Lp2Store, owner: string, rawId: unknown): Promise<RecordProvenanceView> {
  const id = parse(uuid, rawId);
  return store.read(owner, async tx => {
    if (!(await tx.query("SELECT 1 FROM lp2.records WHERE owner_id=$1 AND id=$2", [owner, id])).rows.length) fail("not_found", "記録が見つかりません。", 404);
    const rows = (await tx.query<RecordProvenanceView["sources"][number]>(`
      WITH related AS (
        SELECT $2::uuid AS id
        UNION SELECT t.id FROM lp2.transactions t WHERE t.owner_id=$1 AND t.purchase_id=$2
        UNION SELECT p.id FROM lp2.account_postings p WHERE p.owner_id=$1 AND p.transaction_id=$2
        UNION SELECT p.id FROM lp2.account_postings p JOIN lp2.transactions t ON t.owner_id=p.owner_id AND t.id=p.transaction_id WHERE p.owner_id=$1 AND t.purchase_id=$2
      ), sources AS (
        SELECT r.source_item_id AS id FROM lp2.records r JOIN related x ON x.id=r.id WHERE r.owner_id=$1 AND r.source_item_id IS NOT NULL
        UNION SELECT l.source_item_id FROM lp2.ingestion_links l JOIN related x ON x.id=l.record_id
          JOIN lp2.ingestion_link_decisions d USING(owner_id,source_item_id,decision_revision)
          WHERE l.owner_id=$1 AND d.action='link' AND NOT EXISTS(
            SELECT 1 FROM lp2.ingestion_link_decisions n WHERE n.owner_id=d.owner_id AND n.source_item_id=d.source_item_id AND n.decision_revision>d.decision_revision)
      )
      SELECT s.id,s.state,(length(s.raw_text)>0) AS raw_available
      FROM sources x JOIN lp2.source_items s ON s.owner_id=$1 AND s.id=x.id
      JOIN lp2.ingestion_items i ON i.owner_id=s.owner_id AND i.id=s.id
      ORDER BY s.id LIMIT 31`, [owner, id])).rows;
    return { record_id: id, sources: rows.slice(0, 30), has_more: rows.length > 30 };
  });
}
