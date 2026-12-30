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

  /* Technical lines (session ids, queue positions, transport errors) are for
     development only. They render when the page is opened with ?debug=1 or
     localStorage rc-debug = '1', and never for a normal visitor. */
  const DEBUG = (() => {
    try {
      return localStorage.getItem('rc-debug') === '1' || /[?&]debug=1/.test(location.search);
    } catch (e) {
      return false;
    }
  })();

  function dbg(who, body) {
    if (DEBUG) log(who, body, 'debug');
  }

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

  /* ---------- waiting list + 30 minute countdown ---------- */
  const waitingEl = document.getElementById('waiting');
  const waitPositionEl = document.getElementById('wait-position');
  const waitEtaEl = document.getElementById('wait-eta');
  const waitCountEl = document.getElementById('wait-count');
  const countdownEl = document.getElementById('countdown');
  const cdTimeEl = document.getElementById('cd-time');
  const cdFillEl = document.getElementById('cd-fill');
  const SESSION_SECONDS = 1800;
  let remaining = SESSION_SECONDS;
  let ticker = null;

  function fmtEta(seconds) {
    if (!seconds || seconds <= 0) return 'الآن';
    const m = Math.ceil(seconds / 60);
    if (m <= 1) return 'أقل من دقيقة';
    return m + ' دقيقة';
  }

  function showWaiting(info) {
    if (!waitingEl) return;
    stopCountdown();
    waitingEl.hidden = false;
    const empty = document.getElementById('chat-empty');
    if (empty) empty.classList.add('hidden');
    if (countdownEl) countdownEl.hidden = true;
    if (waitPositionEl) waitPositionEl.textContent = '#' + (info && info.position ? info.position : 1);
    if (waitEtaEl) waitEtaEl.textContent = fmtEta(info && info.nextFreeSeconds);
    if (waitCountEl) waitCountEl.textContent = String((info && info.waiting) || 1);
    if (logEl) logEl.innerHTML = '';
  }

  function hideWaiting() {
    if (waitingEl) waitingEl.hidden = true;
  }

  function paintCountdown() {
    if (!cdTimeEl) return;
    const m = Math.floor(remaining / 60);
    const sec = remaining % 60;
    cdTimeEl.textContent = m + ':' + String(sec).padStart(2, '0');
    if (cdFillEl) cdFillEl.style.width = Math.max(0, (remaining / SESSION_SECONDS) * 100) + '%';
    if (countdownEl) countdownEl.classList.toggle('low', remaining <= 120);
  }

  function startCountdown(seconds) {
    remaining = Number.isFinite(seconds) && seconds > 0 ? seconds : SESSION_SECONDS;
    if (countdownEl) countdownEl.hidden = false;
    paintCountdown();
    if (ticker) clearInterval(ticker);
    ticker = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(ticker);
        ticker = null;
        remaining = 0;
        paintCountdown();
        log('النظام', 'خلصت الـ30 دقيقة، الجلسة انتهت', 'system');
        hideWaiting();
        if (countdownEl) countdownEl.hidden = true;
        if (socket && socket.emit) socket.emit('chat:next', { adult: true });
        return;
      }
      paintCountdown();
    }, 1000);
  }

  function stopCountdown() {
    if (ticker) clearInterval(ticker);
    ticker = null;
    if (countdownEl) countdownEl.hidden = true;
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

    socket.on('connect', () => dbg('system', 'connected'));
    socket.on('connect_error', (err) => {
      dbg('error', 'connect failed: ' + err.message);
      if (err.message === 'INVALID_TOKEN') localStorage.removeItem('rc-identity');
    });
    socket.on('disconnect', () => setState('offline'));

    socket.on('session:ready', (payload) => {
      setState(payload.state, payload.partnerId);
      dbg('system', 'session ' + payload.userId.slice(0, 8) + ' ready (' + payload.state + ')');
      if (!adult) requireAge();
    });

    socket.on('session:replaced', () => dbg('system', 'this session was opened somewhere else'));

    socket.on('queue:waiting', (payload) => {
      showWaiting(payload);
      setState('queued');
      dbg('system', 'waiting in queue (position ' + payload.position + ')');
    });

    socket.on('chat:matched', (payload) => {
      hideWaiting();
      startCountdown(payload && payload.remainingSeconds);
      setState('chatting', payload.partnerId);
      dbg('system', 'matched with ' + payload.partnerId.slice(0, 8));
    });

    socket.on('chat:message', (payload) => log('stranger', payload.text));

    socket.on('session:remaining', (payload) => {
      if (payload && Number.isFinite(payload.seconds) && Math.abs(payload.seconds - remaining) > 2) {
        remaining = payload.seconds;
        paintCountdown();
      }
    });
    socket.on('chat:partner:left', (payload) => {
      stopCountdown();
      setState('idle');
      const why = payload && payload.reason === 'timeout'
        ? 'انتهت الجلسة، رجعت لقائمة الانتظار'
        : 'الشخص الآخر خرج من الشات';
      log('النظام', why, 'system');
      /* back to the waiting list right away, so the user is never left staring
         at a dead chat window */
      if (chatStarted && socket && socket.emit) socket.emit('chat:next', { adult: true });
    });

    socket.on('chat:partner:reconnecting', (payload) => {
      dbg('system', 'stranger lost connection, holding the chat for ' + Math.round(payload.graceMs / 1000) + 's');
    });

    socket.on('chat:partner:back', () => dbg('system', 'stranger reconnected'));
    socket.on('chat:typing', (payload) => {
      if (payload.typing) dbg('system', 'stranger is typing...');
    });

    socket.on('chat:report:received', (payload) => {
      setState('idle');
      log('النظام', 'تم إرسال البلاغ. انتهت المحادثة وآخر الرسائل محفوظة 24 ساعة للمراجعة.', 'system');
    });

    socket.on('chat:blocked', () => {
      setState('idle');
      log('النظام', 'تم الحجب. مش هتتقابل مع الشخص ده تاني.', 'system');
    });

    socket.on('chat:error', (payload) =>
      dbg('error', payload.code + (payload.message ? ': ' + payload.message : '')),
    );

    socket.on('chat:disconnected', () => { stopCountdown(); setState('idle'); });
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
      if (!ack || !ack.ok) dbg('error', 'report failed: ' + ((ack && ack.code) || 'unknown'));
    });
  });

  buttons.block.addEventListener('click', () => {
    if (!socket) return;
    socket.emit('chat:block', {}, (ack) => {
      if (!ack || !ack.ok) dbg('error', 'block failed: ' + ((ack && ack.code) || 'unknown'));
    });
  });

  el('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || !socket) return;
    socket.emit('chat:message', { text }, (ack) => {
      if (ack && ack.ok) {
        log('أنت', text, 'mine');
        input.value = '';
      } else if (ack && ack.code === 'MESSAGE_BLOCKED') {
        log('تنبيه', 'الرسالة اترفضت من فلتر المحتوى', 'error');
      } else {
        dbg('error', 'not delivered: ' + ((ack && ack.code) || 'unknown'));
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

  connect().catch((err) => dbg('error', err.message));
  refreshStats();
  setInterval(refreshStats, 5000);
  setState('offline');
  if (!adult) requireAge();
})();
