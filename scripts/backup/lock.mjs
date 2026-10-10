import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Windows named pipes have a single first server instance. The kernel releases it
// even after TerminateProcess or power loss; neither stale files nor PID reuse apply.
export async function acquireBackupLock(root) {
  if (process.platform !== 'win32') throw new Error('Windows backup locking requires Windows');
  const id = createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex');
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen('\\\\.\\pipe\\lifepilot-backup-' + id, resolve);
  });
  return () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
