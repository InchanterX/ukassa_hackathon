// Test support: real isolated PostgreSQL 17, never an in-memory substitute.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chown, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
const execute = promisify(execFile);
export async function testDatabase(): Promise<{ url: string; stop: () => Promise<void> }> {
  const configured = process.env.PERSISTENCE_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (configured) return { url: configured, stop: async () => {} };
  try { await execute('pg_ctl', ['--version'], { timeout: 5000 }); }
  catch {
    if (process.getuid?.() !== 0 || !/^ID=alpine$/m.test(await readFile('/etc/os-release', 'utf8'))) throw new Error('Real PostgreSQL 17 required for executor component tests');
    // Another component worker may be bootstrapping the same pinned package.
    const deadline = Date.now() + 90000;
    for (;;) {
      try { await execute('apk', ['add', '--no-cache', 'postgresql17'], { timeout: 90000 }); break; }
      catch {
        try { await execute('pg_ctl', ['--version'], { timeout: 5000 }); break; } catch { /* wait for package-manager lock */ }
        if (Date.now() >= deadline) throw new Error('PostgreSQL 17 setup failed');
        await delay(100);
      }
    }
  }
  if (!/\b17\./.test((await execute('pg_ctl', ['--version'], { timeout: 5000 })).stdout)) throw new Error('PostgreSQL 17 required');
  const directory = await mkdtemp(join(tmpdir(), 'executor-pg-'));
  const data = join(directory, 'data');
  let identity: { uid?: number; gid?: number } = {};
  if (process.getuid?.() === 0) {
    identity = { uid: Number((await execute('id', ['-u', 'postgres'], { timeout: 5000 })).stdout), gid: Number((await execute('id', ['-g', 'postgres'], { timeout: 5000 })).stdout) };
    await chown(directory, identity.uid!, identity.gid!);
  }
  const command = (name: string, args: string[]) => execute(name, args, { ...identity, timeout: 20000 });
  const stop = async () => {
    try { await command('pg_ctl', ['-D', data, '-m', 'immediate', '-w', '-t', '10', 'stop']); }
    finally { await rm(directory, { force: true, recursive: true }); }
  };
  try {
    await command('initdb', ['-D', data, '--auth=trust', '--username=ukassa', '--no-locale', '--encoding=UTF8']);
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = (socket.address() as AddressInfo).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    await command('pg_ctl', ['-D', data, '-l', join(directory, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port} -k ${directory}`, '-w', '-t', '15', 'start']);
    return { url: `postgres://ukassa@127.0.0.1:${port}/postgres`, stop };
  } catch (e) { await stop().catch(() => undefined); throw e; }
}
