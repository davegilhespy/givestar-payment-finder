import { X509Certificate } from 'node:crypto';
import pg from 'pg';
let pool;
// A setting in Netlify or Supabase needs fixing. The message is shown on screen, so it never contains a value.
export class SetupError extends Error {}

// Pasting into Netlify can lose the certificate's line breaks or add quotes. Put it back as it was.
export function tidyCertificate(text) {
  const certs = [...String(text || '').replace(/\\r|\\n/g, '\n').matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)]
    .map((m) => `-----BEGIN CERTIFICATE-----\n${m[1].replace(/[^A-Za-z0-9+/=]/g, '').replace(/(.{64})(?=.)/g, '$1\n')}\n-----END CERTIFICATE-----\n`);
  try { certs.forEach((c) => new X509Certificate(c)); } catch { certs.length = 0; }
  if (!certs.length) throw new SetupError('DATABASE_CA is not a complete certificate. Copy the whole file, including the BEGIN and END lines.');
  return certs.join('');
}
export function tidyAddress(text) {
  let u;
  try { u = new URL(String(text || '').trim().replace(/^(["'])(.*)\1$/, '$2')); decodeURIComponent(u.password); }
  catch { throw new SetupError('DATABASE_URL is not a valid address. If the password contains symbols, reset it to letters and numbers only.'); }   // the original error holds the password, so it is dropped
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new SetupError('DATABASE_URL must start with postgresql://. It is not the project URL.');
  if (/YOUR-PASSWORD|YOUR-DATABASE-PASSWORD/i.test(decodeURIComponent(u.password)) || !u.password) throw new SetupError('DATABASE_URL still needs your database password in place of [YOUR-PASSWORD].');
  if (/^(\[.*\])$/.test(decodeURIComponent(u.password))) throw new SetupError('Remove the square brackets around the password in DATABASE_URL.');
  if (/^db\..*\.supabase\.co$/.test(u.hostname)) throw new SetupError('DATABASE_URL is the direct address. Use the Transaction pooler address, port 6543.');
  u.search = '';        // SSL is set below, never by the address
  return u.href;
}
export function explain(e) {
  if (e instanceof SetupError) return e.message;
  const c = e?.code, m = String(e?.message || '');
  if (c === '28P01' || /password authentication failed/i.test(m)) return 'The database password in DATABASE_URL is wrong.';
  if (/tenant or user not found|tenant.*not found/i.test(m)) return 'DATABASE_URL has the wrong user or region. Copy the Transaction pooler address again.';
  if (['ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN'].includes(c)) return 'The database could not be reached. Check DATABASE_URL and that the Supabase project is not paused.';
  if (['SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_SIGNATURE_FAILURE'].includes(c)) return 'DATABASE_CA is not the certificate for this Supabase project. Download it again from Database Settings.';
  if (['42P01', '42703', '42883'].includes(c)) return 'A database table or column is missing. Run schema.sql, then 002, then 003 in Supabase.';
  if (/timeout|terminated/i.test(m) && /connect/i.test(m)) return 'The database could not be reached. Check DATABASE_URL and that the Supabase project is not paused.';
  return null;
}
function getPool() {
  if (pool) return pool;
  const { DATABASE_URL, DATABASE_CA } = process.env;
  for (const [k, v] of Object.entries({ DATABASE_URL, DATABASE_CA })) if (!v) throw new SetupError(`${k} is not set in Netlify. Add it, then redeploy.`);
  pool = new pg.Pool({ connectionString: tidyAddress(DATABASE_URL), max: 4, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 8_000, ssl: { ca: tidyCertificate(DATABASE_CA), rejectUnauthorized: true } });
  return pool;
}
export const db = {
  q: async (text, params) => getPool().query(text, params),
  async tx(fn) {
    const c = await getPool().connect();
    try { await c.query('begin'); const r = await fn((t, p) => c.query(t, p)); await c.query('commit'); return r; }
    catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
  },
};
