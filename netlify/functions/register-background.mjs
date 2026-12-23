import { kick, workerAllowed } from '../../lib/auth.mjs';
import { db } from '../../lib/db.mjs';
import { loadCcew } from '../../lib/register.mjs';
import { workWaiting } from '../../lib/worker.mjs';
export default async (req) => {
  if (!workerAllowed(req)) return new Response('No', { status: 403 });
  try { console.log(`kept ${await loadCcew(db)} charities`); } catch (e) { console.error(e); }   // the failure is saved and shown on screen
  if (await workWaiting(db.q)) await kick('crawl-background');
  return new Response('ok');
};
