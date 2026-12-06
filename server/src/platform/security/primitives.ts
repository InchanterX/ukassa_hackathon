import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export const GUEST_COOKIE = '__Host-ukassa-guest';
export const OPERATOR_COOKIE = '__Host-ukassa-operator';
export type CredentialKind = 'guest' | 'operator' | 'machine';
export interface Identity {
  kind: CredentialKind; storeId: string; principalId: string; sessionId: string;
  expiresAt: Date; credentialId?: string;
}
export class SecurityError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string) { super(code); }
}
export const unauthorized = () => new SecurityError(401, 'unauthenticated');
export const notFound = () => new SecurityError(404, 'not_found');
export function credential(kind: CredentialKind): string {
  return `${{ guest: 'g', operator: 'o', machine: 'm' }[kind]}_${randomBytes(32).toString('base64url')}`;
}
export function credentialHash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
export function validCredential(value: unknown, kind: CredentialKind): value is string {
  const prefix = { guest: 'g', operator: 'o', machine: 'm' }[kind];
  return typeof value === 'string' && new RegExp(`^${prefix}_[A-Za-z0-9_-]{43}$`).test(value);
}
export function readCookie(request: FastifyRequest, name: string): string | undefined {
  const matches = (request.headers.cookie ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
  // Duplicate security cookies are ambiguous, including when a proxy reorders them.
  return matches.length === 1 ? matches[0].slice(name.length + 1) : undefined;
}
export function setCookie(reply: FastifyReply, name: string, value: string, ttlSeconds: number): void {
  reply.header('set-cookie', `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${ttlSeconds}`);
  reply.header('cache-control', 'no-store');
}
export function requireOrigin(request: FastifyRequest, publicOrigin: string): void {
  if (request.headers.origin !== publicOrigin) throw new SecurityError(403, 'origin_denied');
}
/** Use for every personal cache entry; no raw credential or externally selected owner. */
export function scopedKey(namespace: string, storeId: string, integrationId: string, principalId: string, suffix = ''): string {
  return `ukassa:${credentialHash(JSON.stringify([namespace, storeId, integrationId, principalId, suffix]))}`;
}
export function positiveInteger(value: string | undefined, fallback: number): number {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid security configuration');
  return number;
}
