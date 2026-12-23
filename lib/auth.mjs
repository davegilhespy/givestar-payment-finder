import { timingSafeEqual } from 'node:crypto';
export class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const MAX_SESSION_HOURS = 24;

// On unless REQUIRE_MFA is exactly "no" in Netlify, so a missing or mistyped value keeps it on.
export const mfaRequired = () => String(process.env.REQUIRE_MFA || '').trim().toLowerCase() !== 'no';

export function checkClaims(claims, now = Date.now() / 1000) {
  if (mfaRequired() && claims.aal !== 'aal2') throw new HttpError(401, 'Two-factor sign-in is required.');
  const first = Math.min(...(claims.amr || []).map((a) => a.timestamp).filter(Number.isFinite));
  if (!Number.isFinite(first) || now - first > MAX_SESSION_HOURS * 3600) throw new HttpError(401, 'Your session has ended. Please sign in again.');
}

export async function authenticate(req, q) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!token) throw new HttpError(401, 'Please sign in.');
  // Supabase checks the signature and that the session is still live. Only then are the claims read.
  const r = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: process.env.SUPABASE_ANON_KEY, authorization: `Bearer ${token}` } });
  if (!r.ok) throw new HttpError(401, 'Please sign in again.');
  const user = await r.json();
  checkClaims(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')));
  const { rows } = await q('select email, role from app_users where email = lower($1)', [user.email]);
  if (!rows[0]) throw new HttpError(403, 'You do not have access to this tool.');
  return rows[0];
}

export function workerAllowed(req) {
  const a = Buffer.from(req.headers.get('x-worker-secret') || ''), b = Buffer.from(process.env.WORKER_SECRET || '');
  return b.length >= 32 && a.length === b.length && timingSafeEqual(a, b);
}
export async function kick(name) {
  await fetch(`${process.env.URL}/.netlify/functions/${name}`, { method: 'POST', headers: { 'x-worker-secret': process.env.WORKER_SECRET || '' } });
}
