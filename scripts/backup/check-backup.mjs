// Opt-in Windows integration check; uses only a new isolated synthetic database.
import { runBackup, command, decryptBuffer } from './backup.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, access, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import pg from 'pg';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { acquireBackupLock } from './lock.mjs';
import { pathToFileURL } from 'node:url';
const { emptyState } = await import('../../src/contracts/domain.ts');
const { schemaSql } = await import('../../src/platform/database/schema.ts');
const { makeExport, validateExport } = await import('../../src/modules/application/lifecycle.ts');

async function output(job, stdin) {
  let text = ''; job.child.stdout.setEncoding('utf8'); job.child.stdout.on('data', value => { text += value; });
  let errorText = ''; job.child.stderr.setEncoding('utf8'); job.child.stderr.on('data', value => { errorText += value; });
  job.child.stdin.end(stdin);
  try { await job.done; } catch { throw new Error(`Synthetic tool check failed: ${errorText}`); }
  return text;
}
async function control(executable, args) {
  // The detached postgres server can inherit pg_ctl's pipes on Windows. Use no pipes here.
  const child = spawn(executable, args, { windowsHide: true, env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Synthetic pg_ctl failed (${code})`)));
  });
}
const tools = path.resolve('.data/backup-tools');
const pgBin = path.join(tools, 'pgsql/bin');
const ageExe = path.join(tools, 'age/age.exe');
await import('node:fs/promises').then(fs => fs.mkdir('.ai/test-results', { recursive: true }));
const root = process.env.LIFEPILOT_VERIFY_DIRECTORY || await mkdtemp(path.resolve('.ai/test-results/backup-check-'));
const data = path.join(root, 'pgdata');
const listen = net.createServer();
await new Promise(resolve => listen.listen(0, '127.0.0.1', resolve));
const port = listen.address().port;
await new Promise(resolve => listen.close(resolve));
const dbPassword = randomBytes(32).toString('hex');
const passwordFile = path.join(root, 'initdb-password');
await writeFile(passwordFile, dbPassword + '\n', { flag: 'wx', mode: 0o600 });
try {
  await output(command(path.join(pgBin, 'initdb.exe'), ['-D', data, '-U', 'synthetic', '-A', 'scram-sha-256', `--pwfile=${passwordFile}`, '--encoding=UTF8', '--no-locale']));
} finally { await unlink(passwordFile); }
await control(path.join(pgBin, 'pg_ctl.exe'), ['-D', data, '-l', path.join(root, 'server.log'), '-w', 'start', '-o', `-h 127.0.0.1 -p ${port}`]);
const db = new pg.Client({ host: '127.0.0.1', port, user: 'synthetic', password: dbPassword, database: 'postgres' });
try {
  await db.connect();
  const unauthorized = new pg.Client({ host: '127.0.0.1', port, user: 'synthetic', password: 'incorrect-synthetic-password', database: 'postgres' });
  try { await assert.rejects(() => unauthorized.connect()); } finally { await unauthorized.end(); }
  await db.query(schemaSql);
  const state = emptyState();
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIOsAAAAASUVORK5CYII=', 'base64');
  const hash = createHash('sha256').update(image).digest('hex');
  // Use the app's receipt upload against this isolated store to generate valid metadata.
  const { PostgresStore } = await import('../../src/platform/database/store.ts');
  const { ReceiptService } = await import('../../src/platform/receipts.ts');
  const store = new PostgresStore(`postgresql://synthetic:${dbPassword}@127.0.0.1:${port}/postgres`);
  const receipts = new ReceiptService(store, () => { throw new Error('OCR is outside backup check'); });
  await db.query('INSERT INTO lifepilot_state(owner_id,state) VALUES($1,$2)', ['lifepilot-owner', state]);
  await receipts.upload('lifepilot-owner', { name: 'synthetic.png', mime: 'image/png', bytes: image, operation_key: randomUUID(), expected_revision: 0 }, new Date());
  await store.close();
  const keyText = await output(command(path.join(tools, 'age/age-keygen.exe'), []));
  const identity = keyText.split(/\r?\n/).find(line => line.startsWith('AGE-SECRET-KEY-'));
  const recipient = (await output(command(path.join(tools, 'age/age-keygen.exe'), ['-y']), identity + '\n')).trim();
  const caFile = path.join(root, 'synthetic-ca.txt'); await writeFile(caFile, 'unused for loopback integration check');
  const config = { root: path.join(root, 'backups'), pgBin, ageExe, recipient, host: '127.0.0.1', port, user: 'synthetic', caFile };
  const result = await runBackup(config, { password: dbPassword, identity });
  assert.equal(result.status, 'success');
  const bundle = JSON.parse((await decryptBuffer(ageExe, path.join(result.directory, 'lifepilot.json.age'), identity)).toString('utf8'));
  validateExport(bundle);
  assert.equal(bundle.state.receipts[0].original.base64, image.toString('base64'));
  assert.equal(bundle.state.receipts[0].original.sha256, hash);
  assert(!('credentials' in bundle.state));
  const manifest = JSON.parse(await readFile(path.join(result.directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.snapshotConsistent, true);
  assert.equal(manifest.checks.databaseArchiveReadable, true);
  assert.deepEqual((await readdir(result.directory)).sort(), ['database.dump.age', 'lifepilot.json.age', 'manifest.json', 'manifest.json.age']);
  assert.deepEqual(JSON.parse((await decryptBuffer(ageExe, path.join(result.directory, 'manifest.json.age'), identity)).toString('utf8')), manifest);
  const before = await readFile(path.join(result.directory, 'database.dump.age'));
  // Authentication and ciphertext integrity: a modified archive must not decrypt.
  const corrupt = Buffer.from(before); corrupt[corrupt.length - 1] ^= 1;
  const corruptFile = path.join(root, 'corrupt.age'); await writeFile(corruptFile, corrupt);
  await assert.rejects(() => decryptBuffer(ageExe, corruptFile, identity));
  // An occupied lock refuses work and never changes previous archives.
  const releaseLock = await acquireBackupLock(config.root);
  await assert.rejects(() => runBackup(config, { password: dbPassword, identity }));
  assert.deepEqual(await readFile(path.join(result.directory, 'database.dump.age')), before);
  await releaseLock();
  // Simulate a worker dying without finally: the next backup must recover automatically.
  const lockModule = pathToFileURL(path.resolve('scripts/backup/lock.mjs')).href;
  const crashed = spawn(process.execPath, ['--input-type=module', '-e', `import { acquireBackupLock } from ${JSON.stringify(lockModule)}; await acquireBackupLock(${JSON.stringify(config.root)}); console.log('locked');`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => { crashed.stdout.once('data', resolve); crashed.once('error', reject); crashed.once('exit', () => reject(new Error('Lock worker exited before acquiring lock'))); });
    await assert.rejects(() => acquireBackupLock(config.root));
    const exited = new Promise(resolve => crashed.once('exit', resolve));
    crashed.kill(); await exited;
  } finally { crashed.kill(); }
  const afterCrash = await runBackup(config, { password: dbPassword, identity });
  assert.equal(afterCrash.status, 'success');
  await assert.rejects(() => runBackup({ ...config, recipient: 'not-an-age-recipient' }, { password: dbPassword, identity }));
  assert.deepEqual(await readFile(path.join(result.directory, 'database.dump.age')), before);
  const failed = (await readdir(config.root)).filter(name => name.startsWith('lifepilot-') && name !== path.basename(result.directory) && name !== path.basename(afterCrash.directory));
  assert.equal(failed.length, 1);
  await access(path.join(config.root, failed[0], 'FAILED'));
  await assert.rejects(() => access(path.join(config.root, failed[0], 'manifest.json')));
  // Dump restores only into a newly created isolated database; never the production target.
  await db.query('CREATE DATABASE lifepilot_backup_recovery');
  const plaintextDump = await decryptBuffer(ageExe, path.join(result.directory, 'database.dump.age'), identity);
  await output(command(path.join(pgBin, 'pg_restore.exe'), ['--no-owner', '--clean', '--if-exists', '--exit-on-error', '--dbname=lifepilot_backup_recovery'], {
    PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: 'synthetic', PGPASSWORD: dbPassword, PGSSLMODE: 'disable',
  }), plaintextDump);
  const restored = new pg.Client({ host: '127.0.0.1', port, user: 'synthetic', password: dbPassword, database: 'lifepilot_backup_recovery' });
  await restored.connect();
  try {
    const s = (await restored.query('SELECT state FROM lifepilot_state WHERE owner_id=$1', ['lifepilot-owner'])).rows[0].state;
    const originals = (await restored.query('SELECT sha256,mime,bytes FROM lifepilot_receipt_originals WHERE owner_id=$1', ['lifepilot-owner'])).rows;
    const recovered = makeExport(s, new Date(bundle.exported_at), new Map(originals.map(row => [row.sha256, row])));
    assert.deepEqual(recovered, bundle);
  } finally { await restored.end(); }
  const finalRelease = await acquireBackupLock(config.root); await finalRelease();
  if (process.env.LIFEPILOT_VERIFY_BACKUP) {
    // Opt-in local recovery verification. No connection to the production database.
    try {
      const archive = process.env.LIFEPILOT_VERIFY_BACKUP;
      const recoveryIdentity = process.env.LIFEPILOT_BACKUP_IDENTITY;
      const actualBundle = JSON.parse((await decryptBuffer(ageExe, path.join(archive, 'lifepilot.json.age'), recoveryIdentity)).toString('utf8'));
      validateExport(actualBundle);
      const sealed = JSON.parse((await decryptBuffer(ageExe, path.join(archive, 'manifest.json.age'), recoveryIdentity)).toString('utf8'));
      for (const name of ['lifepilot.json.age', 'database.dump.age']) {
        const entry = sealed.files.filter(file => file.name === name);
        const bytes = await readFile(path.join(archive, name));
        if (entry.length !== 1 || createHash('sha256').update(bytes).digest('hex') !== entry[0].sha256) throw new Error('Hash mismatch');
      }
      await db.query('CREATE DATABASE actual_backup_recovery');
      const actualDump = await decryptBuffer(ageExe, path.join(archive, 'database.dump.age'), recoveryIdentity);
      const restore = command(path.join(pgBin, 'pg_restore.exe'), ['--no-owner', '--no-acl', '--clean', '--if-exists', '--exit-on-error', '--dbname=actual_backup_recovery'], { PGHOST:'127.0.0.1', PGPORT:String(port), PGUSER:'synthetic', PGPASSWORD:dbPassword, PGSSLMODE:'disable' });
      restore.child.stdout.resume(); restore.child.stdin.end(actualDump); await restore.done;
      const actual = new pg.Client({ host:'127.0.0.1', port, user:'synthetic', password:dbPassword, database:'actual_backup_recovery' });
      await actual.connect();
      try {
        const actualState = (await actual.query('SELECT state FROM lifepilot_state WHERE owner_id=$1', ['lifepilot-owner'])).rows[0].state;
        const actualOriginals = (await actual.query('SELECT sha256,mime,bytes FROM lifepilot_receipt_originals WHERE owner_id=$1', ['lifepilot-owner'])).rows;
        const actualExport = makeExport(actualState, new Date(actualBundle.exported_at), new Map(actualOriginals.map(row => [row.sha256, row])));
        if (JSON.stringify(actualExport) !== JSON.stringify(actualBundle)) throw new Error('Restored data mismatch');
      } finally { await actual.end(); }
      console.log('PASS: production archive restored into an isolated loopback database; portable JSON and receipt originals match.');
    } catch { throw new Error('Production archive restore verification failed; no production database was changed.'); }
  }
  console.log('PASS: synthetic PostgreSQL dump/restore, portable JSON with receipt image, ciphertext tamper rejection, lock exclusion, previous-backup preservation.');
} finally {
  await db.end();
  await control(path.join(pgBin, 'pg_ctl.exe'), ['-D', data, '-w', 'stop', '-m', 'fast']);
}
