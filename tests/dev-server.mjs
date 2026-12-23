// Local demo only: in-memory database, pretend sign-in, pretend websites. Never deployed.
import http from 'node:http'; import { readFile } from 'node:fs/promises'; import { extname } from 'node:path'; import Papa from 'papaparse';
import { createApi } from '../lib/api.mjs'; import { saveEntries } from '../lib/register.mjs'; import { runWorker } from '../lib/worker.mjs'; import { FetchError } from '../lib/fetcher.mjs'; import { testDb } from './helpers.mjs';
const db = await testDb(), latency = Number(process.env.LATENCY || 5);
let user = { email: 'approver@example.test', role: 'admin' };
const html = (b) => ({ type: 'text/html', status: 200, sha256: 'demo', body: Buffer.from(`<title>Demo</title><body>${b}<p>${'Demo text for a made-up website. '.repeat(10)}`) });
const get = async (u) => {
  await new Promise((r) => setTimeout(r, latency * (0.5 + Math.random())));
  const { hostname, pathname } = new URL(u), n = hostname.slice(1).split('.')[0], k = Number(n.slice(-2)) % 10;
  if (k === 9) throw new FetchError('unreachable', 'ENOTFOUND'); if (k === 8) throw new FetchError('blocked', 'HTTP 403');
  if (pathname === '/') return { url: u, ...html(`Charity ${n} <a href="/donate">Donate</a><a href="/contact">Contact</a><a href="/about">About</a>`) };
  if (pathname === '/donate') return { url: u, ...html(k < 3 ? `<p>Account name: DEMO ONLY</p><p>Sort code: 00-00-01</p><p>Account number: 000${n.slice(-5).padStart(5, '1')}</p>` : k < 5 ? '<form><input name="amount"></form>' : k < 7 ? '<a href="https://www.justgiving.com/demo-charity">JustGiving</a>' : '') };
  return { url: u, ...html('Contact us') };
};
const kick = async (n) => { if (n !== 'crawl-background') return; runWorker(db, { get, search: null, concurrency: 20 }).catch(console.error); };
const api = createApi({ db, kick, authenticate: async () => user });
export async function loadDemo(file) {
  const rows = Papa.parse(await readFile(file, 'utf8')).data;
  const r = await api(new Request('http://x/api/runs', { method: 'POST', body: JSON.stringify({ file_name: 'Payout report (demo).csv', rows }) })), { id } = await r.json();
  for (const reg of ['CCEW', 'OSCR', 'CCNI']) {
    const p = (await db.q(`select distinct on (number,suffix) number,suffix,name from payees where body=$1 and intake='ready'`, [reg])).rows;
    await saveEntries(db, reg, p.filter((x) => x.number !== '102274').map((x, i) => ({ ...x, other_names: [], registered: i % 60 !== 7, website: i % 12 === 5 ? null : `https://c${x.number.replace(/\D/g, '')}.demo.test/`, email: 'demo@example.test', income: 50000 })));
  }
  return id;
}
export const loadStatement = async (file) => (await api(new Request('http://x/api/statements', { method: 'POST', body: JSON.stringify({ file_name: 'Statement report (demo).csv', rows: Papa.parse(await readFile(file, 'utf8')).data }) }))).json();
export { db, api, get };
if (process.argv[1] === new URL(import.meta.url).pathname) {
  if (process.argv[2]) await loadDemo(process.argv[2]);
  if (process.argv[3]) await loadStatement(process.argv[3]);
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
  http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/')) { const ch = []; for await (const c of req) ch.push(c); const r = await api(new Request(`http://x${req.url}`, { method: req.method, body: ch.length ? Buffer.concat(ch) : undefined })); res.writeHead(r.status, Object.fromEntries(r.headers)); return res.end(Buffer.from(await r.arrayBuffer())); }
    if (req.url === '/auth.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end('export const token=async()=>"x";export const signOut=()=>{};export const ensureSignedIn=async()=>{};'); }
    const p = req.url === '/' ? '/index.html' : req.url.split('?')[0].replaceAll('..', '');
    try { const b = await readFile(new URL(`../public${p}`, import.meta.url)); res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream' }); res.end(b); } catch { res.writeHead(404); res.end(); }
  }).listen(8123, '127.0.0.1', () => console.log('http://127.0.0.1:8123'));
}
