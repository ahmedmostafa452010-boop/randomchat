/* Backend location for the chat client.
 * Empty string = same origin (the backend serves this page, the default).
 * On a static host set it to the backend URL.
 * stage: 'live' connects to the backend; 'preview' shows the UI and says the
 * matching backend is not connected yet (no fake connections).
 */
window.__CHAT_BACKEND__ = '';
window.__CHAT_STAGE__ = 'preview';
