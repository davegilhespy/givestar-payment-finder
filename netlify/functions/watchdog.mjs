import { kick } from '../../lib/auth.mjs';
import { db } from '../../lib/db.mjs';
import { workWaiting } from '../../lib/worker.mjs';
// Restarts the search if a worker died, or a retry has come due, and nothing has been picked up in the last 3 minutes.
export default async () => {
  const { rows: [r] } = await db.q(`select exists(select 1 from payees where crawl='running' and locked_at > now() - interval '3 minutes') as busy`);
  if (!r.busy && await workWaiting(db.q)) await kick('crawl-background');
};
export const config = { schedule: '*/5 * * * *' };
