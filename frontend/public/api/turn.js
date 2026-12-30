/* TURN credentials for the video calls, minted here so the account secret
 * never reaches a browser.
 *
 * GET /api/turn -> { iceServers: [...] }
 *
 * The Metered secret key lives in the Vercel environment, never in the page.
 * Metered's own guidance shapes the rest: a brand new credential can take up
 * to two minutes to propagate, and its expiry is a hard cutoff that also hits
 * calls already in progress. So one credential is created with a 48 hour
 * expiry and reused for 24 hours, which keeps propagation off the call path
 * and leaves at least a day of validity for anyone holding it.
 *
 * The free plan is hard-capped (500 MB a month, no card on the account), so
 * this can never bill anyone: past the cap the relay simply stops and calls
 * fall back to a direct connection.
 */
const DOMAIN = process.env.METERED_DOMAIN || 'https://randomegy.metered.live';
const SECRET = process.env.METERED_SECRET_KEY || '';

const CREDENTIAL_TTL_SECONDS = 48 * 3600;
const ROTATE_AFTER_MS = 24 * 3600 * 1000;
const CACHE_HEADERS = 'public, max-age=1800, s-maxage=1800';

/* Used when Metered is unreachable or the free allowance is spent: calls still
   work between anyone who can connect directly. */
const STUN_ONLY = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

let cached = { ice: null, createdAt: 0 };

async function createCredential() {
  const created = await fetch(
    DOMAIN + '/api/v1/turn/credential?secretKey=' + encodeURIComponent(SECRET),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expiryInSeconds: CREDENTIAL_TTL_SECONDS, label: 'random-egy-web' }),
    },
  );
  if (!created.ok) throw new Error('create ' + created.status);
  const credential = await created.json();
  if (!credential || !credential.apiKey) throw new Error('create: no apiKey');

  /* The array comes from Metered so the relay hosts stay theirs to change. */
  const servers = await fetch(DOMAIN + '/api/v1/turn/credentials?apiKey=' + encodeURIComponent(credential.apiKey));
  if (!servers.ok) throw new Error('ice ' + servers.status);
  const ice = await servers.json();
  if (!Array.isArray(ice) || !ice.length) throw new Error('ice: empty');
  return ice;
}

async function currentIce() {
  const fresh = cached.ice && Date.now() - cached.createdAt < ROTATE_AFTER_MS;
  if (fresh) return { ice: cached.ice, cached: true };
  const ice = await createCredential();
  cached = { ice, createdAt: Date.now() };
  return { ice, cached: false };
}

module.exports = async function handler(req, res) {
  if (!SECRET) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({ iceServers: STUN_ONLY, relay: false, reason: 'not_configured' });
    return;
  }
  try {
    const { ice, cached: wasCached } = await currentIce();
    res.setHeader('Cache-Control', CACHE_HEADERS);
    res.status(200).json({ iceServers: ice, relay: true, cached: wasCached });
  } catch (err) {
    /* Never break a call because the relay is unavailable: hand back STUN and
       let the browsers try to connect directly. */
    cached = { ice: null, createdAt: 0 };
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({ iceServers: STUN_ONLY, relay: false, reason: String((err && err.message) || err) });
  }
};
