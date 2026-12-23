import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
export async function testDb() {
  const pg = await PGlite.create();
  for (const f of ['schema.sql', '002_charity_records.sql', '003_own_system.sql']) await pg.exec(await readFile(new URL(`../supabase/${f}`, import.meta.url), 'utf8'));
  await pg.exec(`insert into app_users values ('checker@example.test','checker'),('approver@example.test','approver'),('admin@example.test','admin'),('viewer@example.test','viewer')`);
  const wrap = (c) => async (t, p) => { const r = await c.query(t, p); return { rows: r.rows, rowCount: r.affectedRows }; };
  return { q: wrap(pg), tx: (fn) => pg.transaction((c) => fn(wrap(c))), pg };
}
export async function site(pages) {
  const s = http.createServer((req, res) => {
    const p = pages[req.url];
    if (!p) { res.writeHead(404); return res.end('no'); }
    if (typeof p === 'object') { res.writeHead(p.status, p.headers || {}); return res.end(p.body || ''); }
    res.writeHead(200, { 'content-type': req.url.endsWith('.txt') ? 'text/plain' : 'text/html' }); res.end(p);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}/`, close: () => s.close() };
}
