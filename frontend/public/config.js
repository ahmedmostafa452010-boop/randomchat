/* Random EGY client config.
 * stage:
 *   'supabase' - no server: the browser talks to Supabase directly (free mode)
 *   'live'     - Socket.IO to __CHAT_BACKEND__ (Node build, VPS mode)
 *   'preview'  - UI only, says the backend is not connected yet
 */
window.__CHAT_STAGE__ = 'supabase';
window.__CHAT_BACKEND__ = '';
window.__SUPABASE_URL__ = 'https://clnapdyhlynkdspyttxq.supabase.co';
window.__SUPABASE_KEY__ = 'sb_publishable_3G802ywy5gem22BZvcd6Zw_ciVxS4Bi';
