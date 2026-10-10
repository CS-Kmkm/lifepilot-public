import './load-app.mjs';
import pg from 'pg';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, open, unlink, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Dynamic imports are intentional: hooks must be registered before resolving the TS graph.
const { makeExport, validateExport } = await import('../../src/modules/application/lifecycle.ts');
const { postgresPoolConfig } = await import('../../src/platform/database/store.ts');

// Command failures deliberately exclude stderr: vendor errors can contain connection or data details.
export function command(executable, args, env = {}) {
  const child = spawn(executable, args, { windowsHide: true, env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const done = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error(`${path.basename(executable)} could not start`)));
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`${path.basename(executable)} failed (${code})`)));
  });
  // Install a rejection handler immediately, before stream processing can finish.
  done.catch(() => {});
  return { child, done };
}

async function toBuffer(stream, maxBytes = 512 * 1024 * 1024) {
  const chunks = []; let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('Backup verification size limit exceeded');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function decryptBuffer(ageExe, filename, identity) {
  const job = command(ageExe, ['--decrypt', '--identity', '-', filename]);
  const input = pipeline(Readable.from([identity + '\n']), job.child.stdin);
  const output = toBuffer(job.child.stdout);
  try {
    const [, bytes] = await Promise.all([input, output, job.done]);
    return bytes;
  } finally { job.child.kill(); }
}

export async function encryptStream(ageExe, recipient, stream, filename) {
  const job = command(ageExe, ['--encrypt', '--recipient', recipient]);
  const output = createWriteStream(filename, { flags: 'wx', mode: 0o600 });
  try {
    await Promise.all([pipeline(stream, job.child.stdin), pipeline(job.child.stdout, output), job.done]);
  } finally { job.child.kill(); }
}

export async function verifyBackup(config, directory, identity) {
  const bundle = JSON.parse((await decryptBuffer(config.ageExe, path.join(directory, 'lifepilot.json.age'), identity)).toString('utf8'));
  validateExport(bundle);
  const job = command(path.join(config.pgBin, 'pg_restore.exe'), ['--list']);
  const decryption = command(config.ageExe, ['--decrypt', '--identity', '-', path.join(directory, 'database.dump.age')]);
  try {
    const [, , list] = await Promise.all([
      pipeline(Readable.from([identity + '\n']), decryption.child.stdin),
      pipeline(decryption.child.stdout, job.child.stdin),
      toBuffer(job.child.stdout, 4 * 1024 * 1024),
      decryption.done, job.done,
    ]);
    const text = list.toString('utf8');
    for (const table of ['lifepilot_state', 'lifepilot_rate_limits', 'lifepilot_receipt_originals']) {
      if (!text.includes(`TABLE DATA public ${table} `)) throw new Error('Database archive is missing an application table');
    }
    return { jsonValidated: true, databaseArchiveReadable: true, revision: bundle.state.revision };
  } finally { job.child.kill(); decryption.child.kill(); }
}

export async function runBackup(config, { password, identity }) {
  if (!path.isAbsolute(config.root)) throw new Error('Backup root must be absolute');
  const local = ['127.0.0.1', 'localhost'].includes(config.host);
  if (!local && (config.port !== 5432 || !config.host.endsWith('.pooler.supabase.com'))) throw new Error('A Supabase session pooler on port 5432 is required');
  await mkdir(config.root, { recursive: true });
  const lockPath = path.join(config.root, 'running.lock');
  const lock = await open(lockPath, 'wx');
  let directory;
  let client;
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const ca = await readFile(config.caFile, 'utf8');
    const url = new URL('postgresql://placeholder/postgres');
    url.hostname = config.host; url.port = String(config.port); url.username = config.user; url.password = password;
    client = new pg.Client(postgresPoolConfig(url.toString(), { LIFEPILOT_DATABASE_CA: ca }));
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = (await client.query('SELECT pg_export_snapshot() AS snapshot')).rows[0].snapshot;
    const stateRows = (await client.query('SELECT state FROM public.lifepilot_state WHERE owner_id=$1', ['lifepilot-owner'])).rows;
    if (stateRows.length !== 1) throw new Error('Expected one LifePilot owner state');
    const originalRows = (await client.query('SELECT sha256, mime, bytes FROM public.lifepilot_receipt_originals WHERE owner_id=$1', ['lifepilot-owner'])).rows;
    const originals = new Map(originalRows.map(row => [row.sha256, row]));
    const bundle = makeExport(stateRows[0].state, new Date(), originals);
    validateExport(bundle);
    const name = `lifepilot-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
    directory = path.join(config.root, name);
    await mkdir(directory); // Unique directory: never replace an older run.
    const dump = command(path.join(config.pgBin, 'pg_dump.exe'), ['--format=custom', '--schema=public', '--no-acl', '--no-password', `--snapshot=${snapshot}`], {
      PGHOST: config.host, PGPORT: String(config.port), PGDATABASE: 'postgres', PGUSER: config.user,
      PGPASSWORD: password, PGSSLMODE: local ? 'disable' : 'verify-full', PGSSLROOTCERT: config.caFile, PGCONNECT_TIMEOUT: '15', PGOPTIONS: '-c statement_timeout=900000',
    });
    dump.child.stdin.end();
    try {
      await Promise.all([encryptStream(config.ageExe, config.recipient, dump.child.stdout, path.join(directory, 'database.dump.age')), dump.done]);
    } finally { dump.child.kill(); }
    await encryptStream(config.ageExe, config.recipient, Readable.from([JSON.stringify(bundle)]), path.join(directory, 'lifepilot.json.age'));
    await client.query('ROLLBACK');
    const checks = await verifyBackup(config, directory, identity);
    const files = [];
    for (const filename of ['database.dump.age', 'lifepilot.json.age']) {
      const full = path.join(directory, filename);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(full)) hash.update(chunk);
      files.push({ name: filename, bytes: (await stat(full)).size, sha256: hash.digest('hex') });
    }
    const manifest = JSON.stringify({ version: 1, completedAt: new Date().toISOString(), snapshotConsistent: true, checks, files }, null, 2);
    // Seal file pairing as well as each file's content. An unencrypted manifest alone can be rewritten.
    await encryptStream(config.ageExe, config.recipient, Readable.from([manifest]), path.join(directory, 'manifest.json.age'));
    await writeFile(path.join(directory, 'manifest.json'), manifest, { flag: 'wx' });
    return { status: 'success', directory, checks };
  } catch (error) {
    if (directory) await writeFile(path.join(directory, 'FAILED'), 'Incomplete backup. Do not use for recovery.\n', { flag: 'wx' }).catch(() => {});
    throw error;
  } finally {
    if (client) await client.end().catch(() => {});
    await lock.close();
    await unlink(lockPath); // Only this invocation's lock, after exclusive creation.
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
    const result = process.argv[3] === '--verify'
      ? await verifyBackup(config, process.argv[4], process.env.LIFEPILOT_BACKUP_IDENTITY)
      : await runBackup(config, { password: process.env.LIFEPILOT_BACKUP_PASSWORD, identity: process.env.LIFEPILOT_BACKUP_IDENTITY });
    console.log(JSON.stringify(result));
  } catch {
    console.error('LifePilot backup failed. Existing backups were preserved. Check tool paths, credentials, CA, and connectivity locally.');
    process.exitCode = 1;
  }
}
