/* One URL that answers healthy only when the site, the Supabase project and
 * the realtime endpoint are all actually answering.
 * GET /api/health -> 200 {"status":"healthy", ...} or 503 {"status":"down", ...}
 */
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://clnapdyhlynkdspyttxq.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'sb_publishable_3G802ywy5gem22BZvcd6Zw_ciVxS4Bi';
const SITE = process.env.SITE_URL || 'https://random-egy.vercel.app';

async function timed(name, fn, timeoutMs = 6000) {
  const started = Date.now();
  try {
    const value = await Promise.race([
      fn(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
    ]);
    return { name, ok: true, ms: Date.now() - started, value };
  } catch (err) {
    return { name, ok: false, ms: Date.now() - started, error: String(err && err.message ? err.message : err) };
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  const checks = await Promise.all([
    // the page itself, and that it is the real page and not an error page
    timed('site', async () => {
      const r = await fetch(SITE + '/?health=1', { headers: { 'cache-control': 'no-cache' } });
      const body = await r.text();
      if (r.status !== 200 || !body.includes('Random EGY')) throw new Error('site answered ' + r.status);
      return { status: r.status, bytes: body.length };
    }),
    // Supabase auth service (this is also what the chat needs to sign a visitor in)
    timed('supabase_auth', async () => {
      const r = await fetch(SUPABASE_URL + '/auth/v1/health', { headers: { apikey: SUPABASE_KEY } });
      if (r.status !== 200) throw new Error('auth answered ' + r.status);
      return { status: r.status };
    }),
    // the database behind the matching RPCs: an unauthenticated call must be refused, which proves it is up
    timed('supabase_db', async () => {
      const r = await fetch(SUPABASE_URL + '/rest/v1/chat_rooms?select=id&limit=1', { headers: { apikey: SUPABASE_KEY } });
      if (r.status >= 500) throw new Error('db answered ' + r.status);
      return { status: r.status };
    }),
    // the realtime endpoint: a plain GET is rejected by the websocket service, which still proves it is answering
    timed('supabase_realtime', async () => {
      const r = await fetch(SUPABASE_URL + '/realtime/v1/', { headers: { apikey: SUPABASE_KEY } });
      if (r.status >= 500) throw new Error('realtime answered ' + r.status);
      return { status: r.status };
    }),
  ]);

  const healthy = checks.every((c) => c.ok);
  const body = {
    status: healthy ? 'healthy' : 'down',
    checked_at: new Date().toISOString(),
    checks: Object.fromEntries(checks.map((c) => [c.name, c])),
  };
  res.status(healthy ? 200 : 503).json(body);
};
