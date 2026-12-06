import { readFile } from 'node:fs/promises';

// Readiness includes CA publication, verified TLS, and the app's local health.
export async function waitForCA(path, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  do {
    try { if ((await readFile(path, 'utf8')).includes('-----BEGIN CERTIFICATE-----')) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error('Local CA publication timed out');
}
export async function waitForHTTPS(url, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(Math.max(1, Math.min(3000, deadline - Date.now()))), redirect: 'error' });
      const body = await response.json();
      if (response.ok && body.status === 'ready') return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error('Verified HTTPS health readiness timed out');
}
