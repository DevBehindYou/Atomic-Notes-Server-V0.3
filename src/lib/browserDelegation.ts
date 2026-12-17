import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getEnvIssues } from './env.js';

export const MAX_API_BODY_BYTES = 4 * 1024 * 1024;
export const BROWSER_CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
export const BROWSER_OWNER = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const DELEGATION_WINDOW_MS = 60_000;
const HEX_KEY = /^[a-fA-F0-9]{64}$/;
const SIGNATURE = /^[a-f0-9]{64}$/;
const NONCE = /^[a-f0-9]{32}$/;
const TIMESTAMP = /^(0|[1-9][0-9]{0,15})$/;

export type BrowserConfig = {
  origin: string; key: Buffer; clientId: string; redirectUri: string; pilotEmailDigest?: string;
};

export function allowsBrowserIdentity(config: BrowserConfig, email: string): boolean {
  if (config.pilotEmailDigest === undefined) return true;
  const digest = createHash('sha256').update(email.toLowerCase()).digest();
  return timingSafeEqual(digest, Buffer.from(config.pilotEmailDigest, 'hex'));
}

export function readBrowserConfig(env: NodeJS.ProcessEnv = process.env): BrowserConfig | null {
  if (env.ATOMIC_BROWSER_ENABLED !== 'true' || !HEX_KEY.test(env.ATOMIC_BROWSER_DELEGATION_KEY ?? '')) return null;
  const pilotEmailDigest = env.ATOMIC_BROWSER_PILOT_EMAIL_SHA256;
  if (pilotEmailDigest !== undefined && !HEX_KEY.test(pilotEmailDigest)) return null;
  if (getEnvIssues(env).some(issue => issue.name !== 'ADMIN_API_KEY')) return null;
  try {
    const origin = new URL(env.ATOMIC_BROWSER_ORIGIN ?? '');
    const redirect = new URL(env.GOOGLE_REDIRECT_URI!);
    if (origin.protocol !== 'https:' || origin.origin !== env.ATOMIC_BROWSER_ORIGIN ||
        redirect.protocol !== 'https:' || `${redirect.origin}/api/auth/callback` !== env.GOOGLE_REDIRECT_URI) return null;
    return {
      origin: origin.origin, key: Buffer.from(env.ATOMIC_BROWSER_DELEGATION_KEY!, 'hex'),
      clientId: env.GOOGLE_CLIENT_ID!, redirectUri: env.GOOGLE_REDIRECT_URI!,
      ...(pilotEmailDigest === undefined ? {} : { pilotEmailDigest }),
    };
  } catch {
    return null;
  }
}

export function delegationHeaders(request: Request) {
  const timestamp = request.headers.get('X-Atomic-Timestamp') ?? '';
  const nonce = request.headers.get('X-Atomic-Nonce') ?? '';
  const signature = request.headers.get('X-Atomic-Signature') ?? '';
  const authorization = request.headers.get('Authorization');
  const token = authorization?.slice('Bearer '.length) ?? '';
  const binding = request.headers.get('X-Atomic-Browser-Binding');
  if (!TIMESTAMP.test(timestamp) || !Number.isSafeInteger(Number(timestamp)) ||
      !NONCE.test(nonce) || !SIGNATURE.test(signature) ||
      (authorization !== null && (!authorization.startsWith('Bearer ') || !BROWSER_CREDENTIAL.test(token))) ||
      (binding !== null && !BROWSER_CREDENTIAL.test(binding))) return null;
  return { timestamp, nonce, signature, token, binding: binding ?? '' };
}

export function verifyDelegation(
  fields: NonNullable<ReturnType<typeof delegationHeaders>>, method: string, url: URL, bytes: Buffer, key: Buffer,
) {
  const bodyHash = createHash('sha256').update(bytes).digest('hex');
  const canonical = [fields.timestamp, fields.nonce, method.toUpperCase(), url.pathname + url.search,
    bodyHash, fields.token, fields.binding].join('\n');
  const expected = createHmac('sha256', key).update(canonical, 'utf8').digest();
  return timingSafeEqual(expected, Buffer.from(fields.signature, 'hex'));
}

/** Bound actual bytes even when the request has no usable Content-Length. */
export async function readDelegatedBody(request: Request): Promise<Buffer | null> {
  if (Number(request.headers.get('content-length')) > MAX_API_BODY_BYTES) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > MAX_API_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}
