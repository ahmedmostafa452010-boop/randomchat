/* TURN credentials for the video calls, served from here so the account
 * secret never reaches a browser.
 *
 * GET /api/turn -> { iceServers: [...] }
 *
 * How this is set up on Metered (free plan, no card on the account):
 *   - one static TURN credential named "random-egy-web-static";
 *   - its credential-scoped apiKey lives in the Vercel environment as
 *     METERED_TURN_API_KEY and in the vault. That key only reads that one
 *     credential, so it cannot touch the account;
 *   - this endpoint asks Metered for the iceServers array and hands it to the
 *     page. The relay username/password the page receives belong to that one
 *     credential and can only ever spend the free relay allowance, which is
 *     hard-capped at 500 MB a month with no payment method behind it.
 *
 * Why a static credential rather than minting one per request: Metered says a
 * new credential can take up to two minutes to propagate, and its expiry is a
 * hard cutoff that also kills calls in progress. Minting on demand would put
 * that propagation window on the call path, so the credential is created ahead
 * of time and rotated by hand (create a new one, update METERED_TURN_API_KEY,
 * redeploy) instead.
 *
 * If Metered is unreachable or the allowance is spent, this answers with STUN
 * only: a call then tries a direct connection and never fails because of us.
 */
const DOMAIN = process.env.METERED_DOMAIN || 'https://randomegy.metered.live';
const TURN_API_KEY = process.env.METERED_TURN_API_KEY || '';

/* Vercel caches this at the edge, so the page's request rarely reaches the
   function and Metered is not called on every page load. */
const CACHE_HEADERS = 'public, max-age=1800, s-maxage=1800';

const STUN_ONLY = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

module.exports = async function handler(req, res) {
  if (!TURN_API_KEY) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({ iceServers: STUN_ONLY, relay: false, reason: 'not_configured' });
    return;
  }
  try {
    const response = await fetch(
      DOMAIN + '/api/v1/turn/credentials?apiKey=' + encodeURIComponent(TURN_API_KEY),
    );
    if (!response.ok) throw new Error('metered ' + response.status);
    const ice = await response.json();
    if (!Array.isArray(ice) || !ice.length) throw new Error('metered: empty list');
    res.setHeader('Cache-Control', CACHE_HEADERS);
    res.status(200).json({ iceServers: ice, relay: true });
  } catch (err) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({ iceServers: STUN_ONLY, relay: false, reason: String((err && err.message) || err) });
  }
};
