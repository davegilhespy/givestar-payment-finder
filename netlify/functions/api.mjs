import { createApi } from '../../lib/api.mjs';
import { authenticate, kick } from '../../lib/auth.mjs';
import { db } from '../../lib/db.mjs';
export default createApi({ db, authenticate, kick });
export const config = { path: '/api/*' };
