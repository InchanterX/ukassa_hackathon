import type { paths } from '../../server/src/generated/browser-api';
/** Contract shared with the server; browser requests remain same-origin. */
export type BrowserPaths = paths;
export async function request(path: keyof paths, init?: RequestInit): Promise<Response> {
  return fetch(path, { ...init, credentials: 'same-origin' });
}
