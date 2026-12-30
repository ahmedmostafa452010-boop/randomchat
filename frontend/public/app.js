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
    /* in video mode the camera stays on while queueing, so the panel is alive
       from the first tap; only the call itself is torn down */
    if (videoMode) resetVideoCall(); else stopVideo();
    stopCountdown();
    waitingEl.hidden = false;
    const empty = document.getElementById('chat-empty');
    if (empty) empty.classList.add('hidden');
    if (countdownEl) countdownEl.hidden = true;
    if (waitPositionEl) waitPositionEl.textContent = '#' + (info && info.position ? info.position : 1);
    if (waitCountEl) waitCountEl.textContent = String((info && info.waiting) || 1);

    /* The estimate has to be honest. With nothing running there is no "nearest
       free session", so say that instead of printing الآن. */
    const est = info && info.estimate;
    const etaStat = document.getElementById('wait-eta-stat');
    const note = document.getElementById('wait-note');
    const sub = document.getElementById('wait-sub');
    const title = document.getElementById('wait-title');
    if (est === 'alone') {
      if (etaStat) etaStat.hidden = true;
      if (title) title.textContent = 'أنت أول واحد في الطابور';
      if (sub) sub.textContent = 'مفيش حد تاني على الموقع دلوقتي';
      if (note) note.textContent = 'أول ما حد يدخل، هتتوصل بيه على طول. سيب الصفحة مفتوحة.';
    } else if (est === 'searching') {
      if (etaStat) etaStat.hidden = true;
      if (title) title.textContent = 'أنت في قائمة الانتظار';
      if (sub) sub.textContent = 'في حد تاني مستني معاك دلوقتي';
      if (note) note.textContent = 'أول ما جلسة تفضى، واحد منكم هيتوصل على طول.';
    } else {
      if (etaStat) etaStat.hidden = false;
      if (waitEtaEl) waitEtaEl.textContent = fmtEta(info && info.nextFreeSeconds);
      if (title) title.textContent = 'أنت في قائمة الانتظار';
      if (sub) sub.textContent = 'بندوّر لك على شخص جديد دلوقتي';
      if (note) note.textContent = 'أول ما جلسة تخلص، هنجيب لك شخص على طول.';
    }
    /* On a phone the waiting card sits below the fold in video mode, so the
       same honest line also goes inside the empty partner panel. */
    const soonTitle = document.getElementById('soon-title');
    const soonNote = document.getElementById('soon-note');
    if (soonTitle && soonNote) {
      if (est === 'alone') {
        soonTitle.textContent = 'مفيش حد متاح دلوقتي';
        soonNote.textContent = 'أنت أول واحد في الطابور، وأول ما حد يدخل هيتوصل هنا.';
      } else if (est === 'searching') {
        soonTitle.textContent = 'بندوّر لك على شخص';
        soonNote.textContent = 'في حد تاني مستني معاك، هيتوصل هنا أول ما جلسة تفضى.';
      } else {
        const eta = fmtEta(info && info.nextFreeSeconds);
        soonTitle.textContent = 'فيديو الشخص الآخر';
        soonNote.textContent = eta === 'الآن'
          ? 'أقرب جلسة تفضى حالًا، استنى ثانية'
          : 'أقرب جلسة تفضى بعد ' + eta;
      }
    }
    if (logEl) logEl.innerHTML = '';
  }

  function hideWaiting() {
    if (waitingEl) waitingEl.hidden = true;
    /* the empty partner panel goes back to its neutral text on a match */
    const soonTitle = document.getElementById('soon-title');
    const soonNote = document.getElementById('soon-note');
    if (soonTitle) soonTitle.textContent = 'فيديو الشخص الآخر';
    if (soonNote) soonNote.textContent = 'بيظهر هنا أول ما يتوصل';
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

  function startChat(mode) {
    if (chatStarted) return;
    const chosen = mode === 'video' ? 'video' : 'text';
    localStorage.setItem('rc-mode', chosen);
    applyMode(chosen);
    /* the chooser stays until the session is actually ready: a dead tap that
       silently hides the screen is the worst possible feedback */
    setChooserBusy(true);
    if (chosen === 'video') void prepareVideoPreview();
    if (socket && socket.start) socket.start();
    else showConnBanner('مش قادرين نجهز الجلسة دلوقتي. اضغط حاول تاني.');
  }

  function setChooserBusy(busy) {
    ['choose-text', 'choose-video'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.disabled = !!busy;
    });
    const note = document.getElementById('chooser-note');
    if (note) { note.hidden = !busy; }
  }

  function showConnBanner(text) {
    const bar = document.getElementById('connbanner');
    const label = document.getElementById('connbanner-text');
    if (label && text) label.textContent = text;
    if (bar) bar.hidden = false;
    setChooserBusy(false);
  }

  function hideConnBanner() {
    const bar = document.getElementById('connbanner');
    if (bar) bar.hidden = true;
  }

  const retryBtn = document.getElementById('connbanner-retry');
  if (retryBtn) retryBtn.addEventListener('click', () => location.reload());

  /* The camera mark in the header is a shortcut into video mode: it asks for
     the camera, shows the self preview and puts the visitor in the video queue. */
  async function switchToVideo() {
    if (!requireAge()) return;
    if (!chatStarted) {
      if (modeChoice && modeChoice.hidden) showModeChoice();
      startChat('video');
      return;
    }
    const wasText = !videoMode;
    applyMode('video');
    await prepareVideoPreview();
    if (state === 'chatting' && currentPartnerId) {
      /* already talking in text: bring the camera into this same session */
      if (wasText) void startVideo(currentPartnerId);
    }
  }

  const brand = document.getElementById('brand-video');
  if (brand) brand.addEventListener('click', () => { void switchToVideo(); });

  const chooseText = document.getElementById('choose-text');
  const chooseVideo = document.getElementById('choose-video');
  const videoToText = document.getElementById('video-to-text');
  if (chooseText) chooseText.addEventListener('click', () => startChat('text'));
  if (videoToText) videoToText.addEventListener('click', () => startChat('text'));
  if (chooseVideo) chooseVideo.addEventListener('click', () => startChat('video'));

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
      /* Always ask text or video on entry. A remembered choice used to drop a
         returning visitor straight into text, which is not what the tap on the
         camera icon or a fresh visit should decide for them. */
      if (adult) showModeChoice();
      return;
    }

    identity = await getIdentity();
    meEl.textContent = 'you: ' + identity.userId.slice(0, 8);

    socket = io(BACKEND || undefined, { auth: { token: identity.token }, transports: ['websocket', 'polling'] });
    wireSocket();
  }

  /* ---------- video mode ---------- */
  let video = null;
  let videoMode = false;
  let currentPartnerId = null;

  function applyMode(mode) {
    videoMode = mode === 'video';
    document.body.classList.toggle('mode-video', videoMode);
    document.body.classList.toggle('mode-text', !videoMode);
    ['mic', 'cam'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.disabled = !videoMode;
    });
    ['mic2', 'cam2'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) { b.hidden = !videoMode; b.disabled = !videoMode; }
    });
  }

  function panelLive(which, on) {
    const body = document.querySelector('#panel-' + which + ' .panel-body');
    if (body) body.classList.toggle('live', !!on);
  }

  function badge(id, text) {
    const b = document.getElementById(id);
    if (!b) return;
    if (text) { b.textContent = text; b.hidden = false; } else { b.hidden = true; }
  }

  function stopVideo() {
    if (video) video.stop();
    video = null;
    ['vid-you', 'vid-stranger'].forEach((id) => {
      const v = document.getElementById(id);
      if (v) { v.srcObject = null; v.classList.remove('on'); }
    });
    panelLive('you', false);
    panelLive('stranger', false);
    badge('badge-you', null);
    badge('badge-stranger', null);
    ['mic', 'mic2', 'cam', 'cam2'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.classList.remove('off');
    });
  }

  function mediaFallback(code, message) {
    const wasChatting = state === 'chatting';
    stopVideo();
    applyMode('text');
    localStorage.setItem('rc-mode', 'text');
    if (wasChatting) setState('chatting', currentPartnerId || undefined);
    else setState(state === 'offline' ? 'offline' : 'queued');
    const denied = code && String(code).indexOf('NotAllowed') !== -1;
    log('النظام', denied
      ? 'مش مسموح بالكاميرا أو الميكروفون. كملنا بالشات النصي.'
      : 'مش قادرين نفتح الكاميرا. كملنا بالشات النصي.', 'system');
    dbg('system', 'media: ' + (code || '') + ' ' + (message || ''));
  }

  function attachLocalPreview() {
    if (!video || !video.localStream()) return;
    const v = document.getElementById('vid-you');
    if (v) { v.srcObject = video.localStream(); v.classList.add('on'); }
    panelLive('you', true);
  }

  function createVideoInstance() {
    video = window.createVideoChat({
      signal: (kind, data) => {
        dbg('rtc', 'out ' + kind);
        if (socket && socket.emit) socket.emit('rtc:signal', { kind: kind, data: data });
      },
      onStatus: (state) => {
        if (state === 'permission') { statusEl.textContent = 'بنطلب إذن الكاميرا'; statusEl.className = 'pill wait'; }
        else if (state === 'connecting') { statusEl.textContent = 'بنوصل الفيديو'; statusEl.className = 'pill wait'; }
        else if (state === 'connected') { statusEl.textContent = 'متصل الآن'; statusEl.className = 'pill on'; }
        else if (state === 'recovering') { statusEl.textContent = 'بنحاول نرجّع الفيديو'; statusEl.className = 'pill wait'; }
        else if (state === 'failed') { statusEl.textContent = 'الفيديو اتقطع'; statusEl.className = 'pill wait'; }
      },
      getRemoteElement: () => document.getElementById('vid-stranger'),
      onLocal: () => attachLocalPreview(),
      onRemote: ({ stream }) => {
        const v = document.getElementById('vid-stranger');
        if (v) {
          v.srcObject = stream;
          v.classList.add('on');
          const started = v.play();
          if (started && started.catch) started.catch(() => dbg('rtc', 'remote play blocked'));
        }
        panelLive('stranger', true);
      },
      onMediaState: (st) => {
        const notes = [];
        if (st.cam === false) notes.push('الكاميرا مقفولة');
        if (st.mic === false) notes.push('الميكروفون مكتوم');
        badge('badge-stranger', notes.join(' · '));
      },
      onError: (code, msg) => {
        /* only a camera or microphone problem sends the user back to text; a
           signalling hiccup is retried instead of silently downgrading them */
        if (String(code || '').indexOf('MEDIA_') === 0) mediaFallback(code, msg);
        else { statusEl.textContent = 'بنحاول نوصل الفيديو'; statusEl.className = 'pill wait'; dbg('rtc', code + ' ' + (msg || '')); }
      },
    });
    if (DEBUG) window.__rcVideo = video;
    return video;
  }

  /* Ask for the camera as soon as video mode is picked, so the panel is alive
     while the person waits instead of staying dark until a match. */
  async function prepareVideoPreview() {
    if (!videoMode || !window.createVideoChat) return false;
    if (!video) createVideoInstance();
    const ok = await video.prepare();
    if (ok) attachLocalPreview();
    return ok;
  }

  /* Back to the queue in video mode: end the call, keep the camera. */
  function resetVideoCall() {
    if (video) video.reset();
    attachLocalPreview();
    badge('badge-stranger', null);
    panelLive('stranger', false);
    const v = document.getElementById('vid-stranger');
    if (v) { v.srcObject = null; v.classList.remove('on'); }
  }

  async function startVideo(partnerId) {
    if (!videoMode || !window.createVideoChat) return;
    const myId = socket && socket.userId ? socket.userId() : null;
    const iAmInitiator = !!(myId && partnerId && String(myId) < String(partnerId));
    dbg('rtc', 'ids me=' + String(myId).slice(0, 8) + ' partner=' + String(partnerId).slice(0, 8) + ' init=' + iAmInitiator);
    if (!video) createVideoInstance();
    const ok = await video.start(iAmInitiator);
    if (ok) attachLocalPreview();
  }

  function mediaButtons() {
    return [document.getElementById('mic'), document.getElementById('mic2')];
  }
  function cameraButtons() {
    return [document.getElementById('cam'), document.getElementById('cam2')];
  }
  function markOff(buttons, off) {
    buttons.forEach((b) => { if (b) b.classList.toggle('off', off); });
  }
  function toggleMic() {
    if (!video) return;
    const on = !video.state().mic;
    video.setMic(on);
    markOff(mediaButtons(), !on);
  }
  function toggleCam() {
    if (!video) return;
    const on = !video.state().cam;
    video.setCam(on);
    markOff(cameraButtons(), !on);
  }
  mediaButtons().forEach((b) => b && b.addEventListener('click', toggleMic));
  cameraButtons().forEach((b) => b && b.addEventListener('click', toggleCam));

  function wireSocket() {

    socket.on('connect', () => dbg('system', 'connected'));
    socket.on('connect_error', (err) => {
      dbg('error', 'connect failed: ' + err.message);
      if (err.message === 'INVALID_TOKEN') localStorage.removeItem('rc-identity');
    });
    socket.on('disconnect', () => setState('offline'));

    socket.on('session:ready', (payload) => {
      chatStarted = true;
      hideConnBanner();
      setChooserBusy(false);
      if (modeChoice) modeChoice.hidden = true;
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
      currentPartnerId = payload && payload.partnerId;
      setState('chatting', payload.partnerId);
      dbg('system', 'matched with ' + payload.partnerId.slice(0, 8));
      if (videoMode) startVideo(payload && payload.partnerId);
    });

    socket.on('rtc:signal', (payload) => {
      dbg('rtc', 'in ' + (payload && payload.kind));
      if (video && payload) video.handle(payload.kind, payload.data);
    });
    if (DEBUG) window.__rcSocket = socket;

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
      stopVideo();
      setState('idle');
      log('النظام', 'تم إرسال البلاغ. انتهت المحادثة وآخر الرسائل محفوظة 24 ساعة للمراجعة.', 'system');
    });

    socket.on('chat:blocked', () => {
      stopVideo();
      setState('idle');
      log('النظام', 'تم الحجب. مش هتتقابل مع الشخص ده تاني.', 'system');
    });

    socket.on('chat:error', (payload) => {
      dbg('error', payload.code + (payload.message ? ': ' + payload.message : ''));
      const code = String((payload && payload.code) || '');
      if (code === 'TRANSPORT' || code === 'CHANNEL_ERROR' || code === 'CHANNEL_TIMED_OUT') {
        chatStarted = false;
        showConnBanner('مش قادرين نجهز جلسة جديدة دلوقتي. اضغط حاول تاني.');
      }
    });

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
        log('تنبيه', (ack && ack.message) || 'الرسالة اترفضت من فلتر المحتوى', 'error');
      } else {
        dbg('error', 'not delivered: ' + ((ack && ack.code) || 'unknown'));
      }
    });
  });

  input.addEventListener('input', () => {
    if (socket && state === 'chatting') socket.emit('chat:typing', { typing: input.value.length > 0 });
  });

  async function refreshStats() {
    /* the stats endpoint only exists in the Node build; in the Supabase mode
       there is no server of ours to ask, and the request only 404s */
    if (window.__CHAT_STAGE__ === 'supabase') return;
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
