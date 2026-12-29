/* Stops the free Supabase project pausing after a week with no activity.
 * Runs on a Vercel cron once a day and does the smallest real query it can.
 * GET /api/keepalive -> 200 {"ok":true,"touched":"..."} or 503
 */
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://clnapdyhlynkdspyttxq.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_3G802ywy5gem22BZvcd6Zw_ciVxS4Bi';

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const touched = [];
  try {
    // 1. auth service (counts as project activity)
    const auth = await fetch(SUPABASE_URL + '/auth/v1/health', { headers: { apikey: SUPABASE_KEY } });
    if (auth.status !== 200) throw new Error('auth ' + auth.status);
    touched.push('auth');

    // 2. the database: a real read against the chat tables
    const db = await fetch(SUPABASE_URL + '/rest/v1/chat_rooms?select=id&limit=1', { headers: { apikey: SUPABASE_KEY } });
    if (db.status >= 500) throw new Error('db ' + db.status);
    touched.push('db');

    // 3. housekeeping: drop expired reports, stale queue rows and dead rooms
    const purge = await fetch(SUPABASE_URL + '/rest/v1/rpc/chat_purge_reports', {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, 'content-type': 'application/json' },
      body: '{}',
    });
    touched.push('purge:' + purge.status);

    res.status(200).json({ ok: true, touched, at: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({ ok: false, touched, error: String(err && err.message ? err.message : err), at: new Date().toISOString() });
  }
};
