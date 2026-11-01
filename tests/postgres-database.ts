import type { Pool } from "pg";

/**
 * Drops a test database once its sessions are gone. A pool that was just ended can still have connections closing, and
 * WITH (FORCE) would terminate them (57P01) with an error no listener handles, which fails the run (#195).
 */
export async function dropTestDatabase(admin: Pool, name: string) {
  for (let i = 0; i < 100; i++) {
    if (!Number((await admin.query("SELECT count(*) FROM pg_stat_activity WHERE datname = $1", [name])).rows[0].count)) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}
