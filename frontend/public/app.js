/* Minimal test client for the phase-1 backend. The real UI arrives in a later phase. */
(function () {
  const el = (id) => document.getElementById(id);
  const statusEl = el('status');
  const partnerEl = el('partner');
  const logEl = el('log');
  const statsEl = el('stats');
  const meEl = el('me');
  const ageGate = el('agegate');
  const buttons = {
    start: el('start'),
    next: el('next'),
    disconnect: el('disconnect'),
    send: el('send'),
    report: el('report'),
    block: el('block'),
  };
  const input = el('text');
  const reason = el('reason');

  let socket = null;
  let identity = null;
  let state = 'offline';
  let adult = localStorage.getItem('rc-adult') === '1';

  function log(who, body, kind) {
    const line = document.createElement('div');
    line.className = 'line ' + (kind || '');
    const whoEl = document.createElement('span');
    whoEl.className = 'who';
    whoEl.textContent = who;
    const bodyEl = document.createElement('span');
    bodyEl.className = 'body';
    bodyEl.textContent = body;
    line.append(whoEl, bodyEl);
    logEl.append(line);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function setState(next, partnerId) {
    state = next;
    statusEl.textContent = next;
    statusEl.className =
      'pill ' + (next === 'chatting' ? 'ok' : next === 'queued' ? 'wait' : next === 'offline' ? 'err' : '');
    partnerEl.textContent = partnerId
      ? 'partner ' + partnerId.slice(0, 8)
      : next === 'queued'
        ? 'waiting for a partner'
        : 'no partner';
    const chatting = next === 'chatting';
    buttons.start.disabled = !adult || chatting || next === 'queued' || next === 'offline';
    buttons.next.disabled = !adult || next === 'offline';
    buttons.disconnect.disabled = !chatting;
    buttons.send.disabled = !chatting;
    buttons.report.disabled = !chatting;
    buttons.block.disabled = !chatting;
    input.disabled = !chatting;
    if (chatting) input.focus();
  }

  function requireAge() {
    if (adult) return true;
    ageGate.hidden = false;
    return false;
  }

  el('confirm-age').addEventListener('click', () => {
    adult = true;
    localStorage.setItem('rc-adult', '1');
    ageGate.hidden = true;
    setState(state);
    log('system', 'age confirmed: 18 or older', 'system');
  });
  el('leave-age').addEventListener('click', () => {
    log('system', 'you must be 18 or older to use this', 'error');
  });

  async function getIdentity() {
    const stored = localStorage.getItem('rc-identity');
    if (stored) {
      try {
        const parsed = JSON.parse(stored);
        if (parsed.token && parsed.userId) return parsed;
      } catch (_) {
        /* fall through and request a new one */
      }
    }
    const res = await fetch('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) throw new Error('session request failed: ' + res.status);
    const data = await res.json();
    localStorage.setItem('rc-identity', JSON.stringify(data));
    return data;
  }

  async function connect() {
    identity = await getIdentity();
    meEl.textContent = 'you: ' + identity.userId.slice(0, 8);

    socket = io({ auth: { token: identity.token }, transports: ['websocket', 'polling'] });

    socket.on('connect', () => log('system', 'connected', 'system'));
    socket.on('connect_error', (err) => {
      log('error', 'connect failed: ' + err.message, 'error');
      if (err.message === 'INVALID_TOKEN') localStorage.removeItem('rc-identity');
    });
    socket.on('disconnect', () => setState('offline'));

    socket.on('session:ready', (payload) => {
      setState(payload.state, payload.partnerId);
      log('system', 'session ' + payload.userId.slice(0, 8) + ' ready (' + payload.state + ')', 'system');
      if (!adult) requireAge();
    });

    socket.on('session:replaced', () => log('system', 'this session was opened somewhere else', 'error'));

    socket.on('queue:waiting', (payload) => {
      setState('queued');
      log('system', 'waiting in queue (position ' + payload.position + ')', 'system');
    });

    socket.on('chat:matched', (payload) => {
      setState('chatting', payload.partnerId);
      log('system', 'matched with ' + payload.partnerId.slice(0, 8), 'system');
    });

    socket.on('chat:message', (payload) => log('stranger', payload.text));

    socket.on('chat:partner:left', (payload) => {
      setState('idle');
      log('system', 'stranger left (' + payload.reason + ')', 'system');
    });

    socket.on('chat:partner:reconnecting', (payload) => {
      log('system', 'stranger lost connection, holding the chat for ' + Math.round(payload.graceMs / 1000) + 's', 'system');
    });

    socket.on('chat:partner:back', () => log('system', 'stranger reconnected', 'system'));
    socket.on('chat:typing', (payload) => {
      if (payload.typing) log('system', 'stranger is typing...', 'system');
    });

    socket.on('chat:report:received', (payload) => {
      setState('idle');
      log('system', 'report sent (' + payload.reportId.slice(0, 8) + '). The chat ended and the last messages are held for 24h.', 'system');
    });

    socket.on('chat:blocked', () => {
      setState('idle');
      log('system', 'blocked. You will not be matched with that person again.', 'system');
    });

    socket.on('chat:error', (payload) =>
      log('error', payload.code + (payload.message ? ': ' + payload.message : ''), 'error'),
    );

    socket.on('chat:disconnected', () => setState('idle'));
  }

  buttons.start.addEventListener('click', () => {
    if (!requireAge() || !socket) return;
    socket.emit('chat:start', { adult: true });
  });
  buttons.next.addEventListener('click', () => {
    if (!requireAge() || !socket) return;
    socket.emit('chat:next', { adult: true });
  });
  buttons.disconnect.addEventListener('click', () => socket && socket.emit('chat:disconnect', {}));

  buttons.report.addEventListener('click', () => {
    if (!socket) return;
    socket.emit('chat:report', { reason: reason.value }, (ack) => {
      if (!ack || !ack.ok) log('error', 'report failed: ' + ((ack && ack.code) || 'unknown'), 'error');
    });
  });

  buttons.block.addEventListener('click', () => {
    if (!socket) return;
    socket.emit('chat:block', {}, (ack) => {
      if (!ack || !ack.ok) log('error', 'block failed: ' + ((ack && ack.code) || 'unknown'), 'error');
    });
  });

  el('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || !socket) return;
    socket.emit('chat:message', { text }, (ack) => {
      if (ack && ack.ok) {
        log('you', text, 'me');
        input.value = '';
      } else if (ack && ack.code === 'MESSAGE_BLOCKED') {
        log('error', 'message refused by the content filter', 'error');
      } else {
        log('error', 'not delivered: ' + ((ack && ack.code) || 'unknown'), 'error');
      }
    });
  });

  input.addEventListener('input', () => {
    if (socket && state === 'chatting') socket.emit('chat:typing', { typing: input.value.length > 0 });
  });

  async function refreshStats() {
    try {
      const res = await fetch('/api/stats');
      const data = await res.json();
      statsEl.textContent =
        'online ' + data.online + ' · queued ' + data.queued + ' · chats ' + data.activeRooms + ' · today ' + data.sessionsToday;
    } catch (_) {
      statsEl.textContent = 'stats unavailable';
    }
  }

  connect().catch((err) => log('error', err.message, 'error'));
  refreshStats();
  setInterval(refreshStats, 5000);
  setState('offline');
})();
