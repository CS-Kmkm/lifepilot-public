import { readFileSync, writeFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { detailTypes, physicalSchemaVersion, schemaSql } from "../../src/lp2/schema";

// The table inventory in the ERD document is generated from the DDL, never written by hand.
// Regenerate it after a DDL change with: LIFEPILOT_UPDATE_SCHEMA_INVENTORY=1 pnpm test tests/lp2/schema-inventory.test.ts
const documentPath = new URL(`../../docs/refactoring/physical-schema-erd-v${physicalSchemaVersion}.md`, import.meta.url);
const start = "<!-- schema-inventory:start -->", end = "<!-- schema-inventory:end -->";
type Constraint = { table: string; type: "p" | "u" | "f"; def: string };

async function inventory() {
  const db = new PGlite();
  try {
    await db.exec(schemaSql);
    const tables = (await db.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname='lp2' ORDER BY 1")).rows.map(r => r.name);
    const constraints = (await db.query<Constraint>(`SELECT t.relname AS table, c.contype AS type, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
      WHERE n.nspname='lp2' AND c.contype IN ('p','u','f') ORDER BY 1,2,3`)).rows;
    const triggers = (await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='lp2' AND NOT t.tgisinternal`)).rows[0].count;
    return { tables, constraints, triggers };
  } finally { await db.close(); }
}

function render({ tables, constraints, triggers }: Awaited<ReturnType<typeof inventory>>) {
  const columns = (list: string) => list.split(", ").filter(c => c !== "owner_id").join(",");
  const typeOf: Record<string, string> = detailTypes;
  const foreign = constraints.filter(c => c.type === "f");
  const restrict = foreign.filter(c => /ON DELETE RESTRICT/.test(c.def)).length;
  const rows = tables.map(table => {
    const own = constraints.filter(c => c.table === table);
    const key = own.filter(c => c.type === "p").map(c => c.def.match(/\(([^)]*)\)/)![1].replace("owner_id", "owner").split(", ").join(",")).join("");
    const unique = own.filter(c => c.type === "u").map(c => columns(c.def.match(/\(([^)]*)\)/)![1])).join("; ");
    const refs = own.filter(c => c.type === "f").map(c => {
      const [, from, target, to] = c.def.match(/FOREIGN KEY \(([^)]*)\) REFERENCES lp2\.(\w+)\(([^)]*)\)/)!;
      const mark = /ON DELETE RESTRICT/.test(c.def) ? "" : "※", remote = columns(to);
      return columns(from) ? `${columns(from)}→${target}${remote === "id" ? "" : `(${remote})`}${mark}` : `owner→${target}${mark}`;
    }).join("; ");
    return `| \`${table}\` | ${typeOf[table] ?? ""} | ${key} | ${unique} | ${refs} |`;
  });
  return [start,
    `表${tables.length}、Record種別${Object.keys(detailTypes).length}、外部キー${foreign.length}（ON DELETE RESTRICT ${restrict}、NO ACTION ${foreign.length - restrict}、遅延可能 ${foreign.filter(c => /DEFERRABLE/.test(c.def)).length}）、一意制約${constraints.filter(c => c.type === "u").length}、トリガー${triggers}。`,
    "", "| テーブル | Record種別 | 主キー | 一意（owner以外） | 参照（owner以外の列→表） |", "| --- | --- | --- | --- | --- |", ...rows, end].join("\n");
}

describe("LP2 physical schema inventory document", () => {
  it("matches the inventory generated from the current DDL", async () => {
    const document = readFileSync(documentPath, "utf8").replace(/\r\n/g, "\n");
    const [before, rest] = document.split(start), after = rest?.split(end)[1];
    expect(after, `${start} … ${end} block`).toBeDefined();
    const generated = render(await inventory());
    if (process.env.LIFEPILOT_UPDATE_SCHEMA_INVENTORY === "1") writeFileSync(documentPath, `${before}${generated}${after}`);
    else expect(`${start}${rest.split(end)[0]}${end}`).toBe(generated);
  }, 60000);
});
