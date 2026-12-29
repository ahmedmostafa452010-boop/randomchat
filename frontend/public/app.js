/* Minimal test client for the phase-1 backend. The real UI arrives in a later phase. */
(function () {
  const BACKEND = (window.__CHAT_BACKEND__ ? String(window.__CHAT_BACKEND__) : '').replace(/\/+$/, '');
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
    const empty = document.getElementById('chat-empty');
    if (empty) empty.classList.add('hidden');
    logEl.scrollTop = logEl.scrollHeight;
  }

  function setState(next, partnerId) {
    state = next;
    const statusText = {
      offline: 'غير متصل',
      idle: 'جاهز',
      queued: 'جاري البحث',
      chatting: 'متصل الآن',
      reconnecting: 'إعادة الاتصال',
      preview: 'معاينة',
    };
    statusEl.textContent = statusText[next] || next;
    statusEl.className =
      'pill ' + (next === 'chatting' ? 'ok' : next === 'queued' ? 'wait' : next === 'offline' ? 'err' : '');
    partnerEl.textContent = partnerId
      ? 'الشخص الآخر ' + partnerId.slice(0, 8)
      : next === 'queued'
        ? 'جاري البحث عن شخص...'
        : 'لا يوجد شخص بعد';
    const liveYou = document.getElementById('live-you');
    const liveStranger = document.getElementById('live-stranger');
    const on = next === 'chatting';
    if (liveYou) {
      liveYou.classList.toggle('on', on);
      liveYou.lastChild.textContent = on ? ' متصل الآن' : ' غير متصل';
    }
    if (liveStranger) {
      liveStranger.classList.toggle('on', on);
      liveStranger.lastChild.textContent = on ? ' متصل الآن' : ' غير متصل';
    }
    const nextSub = document.getElementById('next-sub');
    if (nextSub) {
      nextSub.textContent =
        next === 'queued' ? 'جاري البحث عن شخص جديد...' : next === 'chatting' ? 'انتقل إلى شخص جديد' : 'البحث عن شخص جديد...';
    }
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

  /* Text-only toggle. Phase 1 has no video at all, so the switch stays on and
     turning it off explains that video is not available yet instead of faking it. */
  const textOnlyBtn = document.getElementById('textonly');
  const textOnlySub = document.getElementById('textonly-sub');
  if (textOnlyBtn) {
    textOnlyBtn.addEventListener('click', () => {
      const wantsVideo = textOnlyBtn.classList.contains('on');
      if (wantsVideo) {
        textOnlyBtn.classList.remove('on');
        textOnlyBtn.setAttribute('aria-checked', 'false');
        if (textOnlySub) textOnlySub.textContent = 'الفيديو قريبًا - الدردشة نصية الآن';
        log('system', 'الفيديو غير متاح بعد، الدردشة النصية شغالة', 'system');
        setTimeout(() => {
          textOnlyBtn.classList.add('on');
          textOnlyBtn.setAttribute('aria-checked', 'true');
          if (textOnlySub) textOnlySub.textContent = 'بدون فيديو';
        }, 2200);
      } else {
        textOnlyBtn.classList.add('on');
        textOnlyBtn.setAttribute('aria-checked', 'true');
        if (textOnlySub) textOnlySub.textContent = 'بدون فيديو';
      }
    });
  }

  /* Text-or-video choice, shown right after the 18+ gate. */
  const modeChoice = document.getElementById('modechoice');
  const videoNote = document.getElementById('video-note');
  let chatStarted = false;

  function showModeChoice() {
    if (modeChoice) modeChoice.hidden = false;
  }

  function startChat() {
    if (chatStarted) return;
    chatStarted = true;
    localStorage.setItem('rc-mode', 'text');
    document.body.classList.add('mode-text');
    if (modeChoice) modeChoice.hidden = true;
    if (socket && socket.start) socket.start();
  }

  const chooseText = document.getElementById('choose-text');
  const chooseVideo = document.getElementById('choose-video');
  const videoToText = document.getElementById('video-to-text');
  if (chooseText) chooseText.addEventListener('click', startChat);
  if (videoToText) videoToText.addEventListener('click', startChat);
  if (chooseVideo) {
    chooseVideo.addEventListener('click', () => {
      if (videoNote) videoNote.hidden = false;
      log('النظام', 'الفيديو قريبًا - الدردشة النصية متاحة الآن', 'system');
    });
  }

  el('confirm-age').addEventListener('click', () => {
    adult = true;
    localStorage.setItem('rc-adult', '1');
    ageGate.hidden = true;
    setState(state);
    log('النظام', 'تم تأكيد العمر: 18 أو أكثر', 'system');
    if (window.__CHAT_STAGE__ === 'supabase' && !chatStarted) showModeChoice();
  });
  el('leave-age').addEventListener('click', () => {
    log('تنبيه', 'لازم يكون عمرك 18 سنة أو أكثر', 'error');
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
    const res = await fetch(BACKEND + '/api/session', {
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
    if (window.__CHAT_STAGE__ === 'preview') {
      log('النظام', 'الواجهة جاهزة - خدمة المطابقة لم تُوصَّل بعد', 'system');
      statusEl.textContent = 'preview';
      statusEl.className = 'pill wait';
      partnerEl.textContent = 'الدردشة تفتح قريبًا';
      return;
    }
    if (window.__CHAT_STAGE__ === 'supabase' && window.RandomEgySocketAdapter) {
      socket = window.RandomEgySocketAdapter.create({
        url: window.__SUPABASE_URL__,
        key: window.__SUPABASE_KEY__,
      });
      wireSocket();
      /* The visitor picks text or video first; only text queues for a partner. */
      if (localStorage.getItem('rc-mode') === 'text') startChat();
      else showModeChoice();
      return;
    }

    identity = await getIdentity();
    meEl.textContent = 'you: ' + identity.userId.slice(0, 8);

    socket = io(BACKEND || undefined, { auth: { token: identity.token }, transports: ['websocket', 'polling'] });
    wireSocket();
  }

  function wireSocket() {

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
      const res = await fetch(BACKEND + '/api/stats');
      const data = await res.json();
      statsEl.textContent =
        'online ' + data.online + ' · queued ' + data.queued + ' · chats ' + data.activeRooms + ' · today ' + data.sessionsToday;
    } catch (_) {
      statsEl.textContent = 'الإحصائيات غير متاحة الآن';
    }
  }

  connect().catch((err) => log('error', err.message, 'error'));
  refreshStats();
  setInterval(refreshStats, 5000);
  setState('offline');
  if (!adult) requireAge();
})();
