import pg from 'pg';
let pool;
function getPool() {
  if (pool) return pool;
  const { DATABASE_URL, DATABASE_CA } = process.env;
  if (!DATABASE_URL || !DATABASE_CA) throw new Error('Set DATABASE_URL and DATABASE_CA in Netlify (see README).');
  const u = new URL(DATABASE_URL); u.search = '';        // SSL is set below, never by the address
  pool = new pg.Pool({ connectionString: u.href, max: 4, idleTimeoutMillis: 10_000, ssl: { ca: DATABASE_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true } });
  return pool;
}
export const db = {
  q: (text, params) => getPool().query(text, params),
  async tx(fn) {
    const c = await getPool().connect();
    try { await c.query('begin'); const r = await fn((t, p) => c.query(t, p)); await c.query('commit'); return r; }
    catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
  },
};
