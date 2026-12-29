(function () {
  'use strict';
  var APK_URL = '/WAYN.apk';
  var MAP = { z: 7, x0: 72, y0: 50, w: 1536, h: 1280 };
  var $ = function (id) { return document.getElementById(id); };

  var key = null, topic = '', devices = {}, selected = '', pass = '';
  var wanted = '';
  try { wanted = localStorage.getItem('fp_wanted') || ''; } catch (e) { wanted = ''; }
  var pendingReq = null, onUnlocked = null;

  function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

  /** Finds the device in the topic that belongs to the row he picked: exact name, then the model inside it. */
  function pickByLabel(found, label) {
    var want = norm(label);
    if (!want) return '';
    var ids = Object.keys(found);
    var i;
    for (i = 0; i < ids.length; i++) if (norm(found[ids[i]].name) === want) return ids[i];
    for (i = 0; i < ids.length; i++) {
      var have = norm(found[ids[i]].name);
      if (have && (want.indexOf(have) >= 0 || have.indexOf(want) >= 0)) return ids[i];
    }
    var parts = want.split(' ').filter(function (x) { return x.length >= 3; });
    for (i = 0; i < ids.length; i++) {
      var h2 = norm(found[ids[i]].name);
      for (var j = 0; j < parts.length; j++) if (h2.indexOf(parts[j]) >= 0) return ids[i];
    }
    return '';
  }

  function project(lat, lon) {
    var scale = 256 * Math.pow(2, MAP.z);
    var x = ((lon + 180) / 360) * scale - MAP.x0 * 256;
    var r = (lat * Math.PI) / 180;
    var y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * scale - MAP.y0 * 256;
    return { x: x, y: y, inside: x >= 0 && y >= 0 && x <= MAP.w && y <= MAP.h };
  }

  function ago(ms, now) {
    var s = Math.max(0, Math.round((now - ms) / 1000));
    if (s < 60) return 'قبل ' + s + ' ثانية';
    var m = Math.round(s / 60);
    if (m < 60) return 'قبل ' + m + ' دقيقة';
    var h = Math.round(m / 60);
    if (h < 24) return 'قبل ' + h + ' ساعة';
    return 'قبل ' + Math.round(h / 24) + ' يوم';
  }

  function deriveKey(p) {
    var enc = new TextEncoder();
    return crypto.subtle.digest('SHA-256', enc.encode('FindPhone|' + p)).then(function (salt) {
      return crypto.subtle.importKey('raw', enc.encode(p), 'PBKDF2', false, ['deriveKey']).then(function (base) {
        return crypto.subtle.deriveKey(
          { name: 'PBKDF2', salt: salt, iterations: 120000, hash: 'SHA-256' },
          base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
      });
    });
  }

  function topicFor(p) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode('FindPhone-topic|' + p)).then(function (h) {
      var hex = Array.prototype.map.call(new Uint8Array(h), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
      return 'fp-' + hex.slice(0, 24);
    });
  }

  function openBlob(k, b64) {
    var raw = Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, k, raw.slice(12)).then(function (pt) {
      return JSON.parse(new TextDecoder().decode(pt));
    });
  }

  function lastTs(d) { return d.points.length ? d.points[d.points.length - 1].ts : 0; }

  // ---- this browser as one more device on the same channel (only after a tap, only while the tab is open)
  var webId = '', webWatch = -1, webKey = null, webSent = 0, webLast = null, webBat = -1;
  var webTick = null, webLastOk = 0, webBusy = false, webLocal = null, webPubErr = '';

  function webName() {
    var ua = navigator.userAgent || '';
    var b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
      : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'متصفح';
    var p = /Android/.test(ua) ? 'أندرويد' : /iPhone|iPad/.test(ua) ? 'آيفون' : /Windows/.test(ua) ? 'ويندوز'
      : /Mac OS/.test(ua) ? 'ماك' : '';
    return p ? 'متصفح — ' + b + ' (' + p + ')' : 'متصفح — ' + b;
  }

  function webDeviceId() {
    if (webId) return webId;
    try { webId = localStorage.getItem('fp_webid') || ''; } catch (e) { webId = ''; }
    if (!webId) {
      var a = new Uint8Array(4);
      crypto.getRandomValues(a);
      webId = 'web-' + Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
      try { localStorage.setItem('fp_webid', webId); } catch (e) { }
    }
    return webId;
  }

  function sealBlob(pass, text) {
    var enc = new TextEncoder();
    var ready = webKey ? Promise.resolve(webKey) : crypto.subtle.digest('SHA-256', enc.encode('FindPhone|' + pass))
      .then(function (salt) {
        return crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey'])
          .then(function (base) {
            return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: 120000, hash: 'SHA-256' },
              base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
          });
      }).then(function (k) { webKey = k; return k; });
    return ready.then(function (k) {
      var iv = crypto.getRandomValues(new Uint8Array(12));
      return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, k, enc.encode(text)).then(function (ct) {
        var out = new Uint8Array(12 + ct.byteLength);
        out.set(iv, 0); out.set(new Uint8Array(ct), 12);
        var s = '';
        for (var i = 0; i < out.length; i++) s += String.fromCharCode(out[i]);
        return btoa(s);
      });
    });
  }

  // ---- visible state: one line that always says where we are
  function webState(text, spinning) {
    var box = $('webstat'), tx = $('webstatxt'), sp = $('webspin');
    if (!box || !tx) return;
    box.classList.remove('hidden');
    tx.textContent = text || '';
    if (sp) sp.classList.toggle('hidden', !spinning);
  }

  function webErr(name) {
    var el = $('weberr');
    if (!el) return;
    el.textContent = '';
    if (name) {
      el.appendChild(document.createTextNode('آخر خطأ من المتصفح: '));
      var sp = document.createElement('span');
      sp.dir = 'ltr';
      sp.textContent = name;
      el.appendChild(sp);
    }
    el.classList.toggle('hidden', !name);
  }

  function webNote(t) { var n = $('webnote'); if (n) n.textContent = t; }

  function webButtons(on) {
    var a = $('webshare'), b = $('webstop');
    if (a) a.classList.toggle('hidden', !!on);
    if (b) b.classList.toggle('hidden', !on);
  }

  function webTicker() {
    if (webTick) { clearInterval(webTick); webTick = null; }
    webTick = setInterval(function () {
      if (!webLastOk) return;
      var s = Math.max(0, Math.round((Date.now() - webLastOk) / 1000));
      webState('بيتابع مكانك دلوقتي — آخر تحديث قبل ' + s + ' ثانية.', false);
    }, 1000);
  }

  function permState() {
    try {
      if (navigator.permissions && navigator.permissions.query)
        return navigator.permissions.query({ name: 'geolocation' })
          .then(function (p) { return p.state; }, function () { return 'prompt'; });
    } catch (e) { }
    return Promise.resolve('prompt');
  }

  var DENY_TEXT = 'المتصفح رافض إذن المكان للموقع ده. دوس علامة القفل (أو ℹ) جنب العنوان ← الأذونات ← المكان ← السماح، وبعدها دوس الزرار تاني.';

  function webDenied(name) {
    webButtons(false);
    webState('المتصفح مش مسموح له يقرا مكانك.', false);
    webNote(DENY_TEXT);
    webErr(name || 'PERMISSION_DENIED');
    if (webTick) { clearInterval(webTick); webTick = null; }
  }

  /** Called when the card appears: a site that was blocked before must not look like a working button. */
  function webPrecheck() {
    permState().then(function (st) {
      if (st === 'denied') {
        webButtons(false);
        webState('المتصفح مش مسموح له يقرا مكانك من قبل.', false);
        webNote(DENY_TEXT);
        webErr('PERMISSION_DENIED (من إعدادات المتصفح)');
      } else if (st === 'granted') {
        webState('المتصفح مسموح له بالمكان. دوس الزرار عشان يبدأ.', false);
        webErr('');
      } else {
        webState('', false);
      }
    });
  }

  function webPayload(pos) {
    var now = Date.now();
    var o = {
      v: 2, t: Math.floor(now / 1000), id: webDeviceId(),
      lat: pos.coords.latitude, lon: pos.coords.longitude,
      lt: Math.floor((pos.timestamp || now) / 1000),
      m: webName(), n: webName()
    };
    if (pos.coords.accuracy) o.acc = Math.round(pos.coords.accuracy);
    if (webBat >= 0) o.bat = webBat;
    return JSON.stringify(o);
  }

  function webPush(pos) {
    var now = Date.now();
    webLastOk = now;
    // the row and the map come from this, so they show up even when the relay is slow
    webLocal = { lat: pos.coords.latitude, lon: pos.coords.longitude,
                 acc: pos.coords.accuracy ? Math.round(pos.coords.accuracy) : 0, ts: now };
    if (selected !== webDeviceId()) { selected = webDeviceId(); }
    try { render(); } catch (e) { }
    webTicker();
    if (webLast && now - webSent < 20000) {
      var dLat = Math.abs(pos.coords.latitude - webLast.latitude);
      var dLon = Math.abs(pos.coords.longitude - webLast.longitude);
      if (dLat < 0.0002 && dLon < 0.0002) return;
    }
    webSent = now;
    webLast = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
    // ntfy refuses publishes that carry a web Origin, so the same-origin relay posts it server side
    sealBlob(pass, webPayload(pos)).then(function (body) {
      return fetch('/api/relay', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: topic, body: body })
      }).then(function (r) { return r.json().catch(function () { return {}; }); });
    }).then(function (j) {
      if (j && j.ok) {
        webErr('');
        webPubErr = '';
        setTimeout(function () { try { load(); } catch (e) { } }, 1200);
      } else {
        webPubErr = 'relay ' + ((j && j.status) || (j && j.error) || 'unknown');
        webState('مكانك اتقرا، بس مش بيوصل للسيرفر. اتأكد من النت.', false);
        webErr(webPubErr);
        try { render(); } catch (e) { }
      }
    }).catch(function (e) {
      webPubErr = 'relay ' + (e && e.name ? e.name : 'error');
      webState('مكانك اتقرا، بس مش بيوصل للسيرفر. اتأكد من النت.', false);
      webErr(webPubErr);
      try { render(); } catch (e) { }
    });
  }

  /** One place that turns a geolocation error into the right sentence and the raw name. */
  function webFail(err) {
    var code = err && err.code;
    var name = code === 1 ? 'PERMISSION_DENIED' : code === 2 ? 'POSITION_UNAVAILABLE' : code === 3 ? 'TIMEOUT'
      : (err && err.name) ? err.name : 'UNKNOWN';
    if (code === 1) { webDenied(name); return; }
    if (code === 2) {
      webState('المكان مقفول على التليفون، فمفيش مكان يتقرا.', false);
      webNote('شغّل الموقع من إعدادات التليفون (أو من الشريط السريع فوق)، وبعدها دوس الزرار تاني.');
    } else if (code === 3) {
      webState('المتصفح استنى إشارة مكان ومسكتش.', false);
      webNote('ده بيحصل جوّه المباني. قرّب من شباك أو اطلع بره شوية، وبعدها دوس الزرار تاني.');
    } else {
      webState('مش قادر أقرا مكان المتصفح.', false);
      webNote('جرّب تاني، ولو كمل كده قولّي الرسالة اللي تحت.');
    }
    webErr(name);
    if (webTick) { clearInterval(webTick); webTick = null; }
  }

  function webWatchStart() {
    try {
      webWatch = navigator.geolocation.watchPosition(function (pos) {
        webButtons(true);
        webPush(pos);
      }, webFail, { enableHighAccuracy: true, maximumAge: 15000, timeout: 25000 });
    } catch (e) { webFail(e); }
  }

  function webStart() {
    if (webBusy) return;
    if (!navigator.geolocation) { webState('المتصفح ده مش بيدعم تحديد المكان.', false); webErr('NO_GEOLOCATION'); return; }
    if (!key || !topic) { webState('اكتب الكود الأول.', false); return; }
    webBusy = true;
    webButtons(false);
    webErr('');
    try {
      var hid = JSON.parse(localStorage.getItem('fp_hidden') || '[]');
      var hi = hid.indexOf(webDeviceId());
      if (hi >= 0) { hid.splice(hi, 1); localStorage.setItem('fp_hidden', JSON.stringify(hid)); }
    } catch (e) { }
    webState('بنجيب مكانك…', true);
    webNote('لو المتصفح سأل عن المكان، اختار «السماح».');
    try {
      if (navigator.getBattery) {
        navigator.getBattery().then(function (b) {
          function set() { webBat = Math.round(b.level * 100); }
          set();
          b.addEventListener('levelchange', set);
        }).catch(function () { });
      }
    } catch (e) { }
    permState().then(function (st) {
      if (st === 'denied') { webBusy = false; webDenied('PERMISSION_DENIED'); return; }
      // one shot first: it answers fast, and its error says exactly what is wrong
      try {
        navigator.geolocation.getCurrentPosition(function (pos) {
          webBusy = false;
          webButtons(true);
          webNote('المتصفح بيبعت وهو مفتوح بس. أول ما تقفل التاب بيقف. للتتبع في الخلفية لازم التطبيق.');
          webPush(pos);
          webWatchStart();
        }, function (err) {
          webBusy = false;
          webFail(err);
        }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
      } catch (e) {
        webBusy = false;
        webFail(e);
      }
    });
  }

  function webStop() {
    try { if (webWatch !== -1 && navigator.geolocation) navigator.geolocation.clearWatch(webWatch); } catch (e) { }
    webWatch = -1;
    if (webTick) { clearInterval(webTick); webTick = null; }
    webButtons(false);
    webLocal = null;
    webPubErr = '';
    try { render(); } catch (e) { }
    webState('وقفت المشاركة من المتصفح ده.', false);
    webNote('المكان اللي اتبعت قبل كده بيفضل في القناة.');
  }

  function webForget() {
    try {
      var hid = JSON.parse(localStorage.getItem('fp_hidden') || '[]');
      if (hid.indexOf(webDeviceId()) < 0) hid.push(webDeviceId());
      localStorage.setItem('fp_hidden', JSON.stringify(hid));
    } catch (e) { }
    if (selected === webDeviceId()) selected = '';
    render();
    webNote('اتشال من اللستة على الجهاز ده. الرسائل القديمة لسه في القناة، فممكن يظهر على جهاز تاني.');
  }

  function show(el, on) { el.classList.toggle('hidden', !on); }

  function setError(m) { $('errmsg').textContent = m; show($('errbox'), !!m); }


  // ---- encrypted cache: keeps the ciphertext of the newest signals on this device only ----
  var CACHE_KEY = 'fp_cache_v1';
  var CACHE_MAX = 800;
  var cacheOff = false;

  function readCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch (e) { return {}; }
  }
  function writeCache(o) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(o)); } catch (e) { }
  }
  function stashCipher(t, entries) {
    var all = readCache();
    var bucket = all[t] || {};
    entries.forEach(function (e) { if (e.id && e.ct) bucket[e.id] = e.ct; });
    var ids = Object.keys(bucket);
    if (ids.length > CACHE_MAX) {
      ids.slice(0, ids.length - CACHE_MAX).forEach(function (k) { delete bucket[k]; });
    }
    all[t] = bucket;
    writeCache(all);
    return bucket;
  }
  function cachedCipher(t) { return readCache()[t] || {}; }

  function distM(aLat, aLon, bLat, bLon) {
    var R = 6371000, dLat = (bLat - aLat) * Math.PI / 180, dLon = (bLon - aLon) * Math.PI / 180;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function hhmm(ts) {
    var d = new Date(ts);
    var hh = d.getHours(), mm = d.getMinutes();
    return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
  }
  function dayKey(ts) { var d = new Date(ts); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }
  function dayLabel(ts) {
    var now = new Date(), d = new Date(ts);
    var a = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var b = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var diff = Math.round((a - b) / 86400000);
    if (diff === 0) return 'النهاردة';
    if (diff === 1) return 'امبارح';
    return d.getDate() + '/' + (d.getMonth() + 1);
  }

  // Turns raw points into "was here from X to Y" stops: same place within 250m, no gap over 20 minutes.
  function buildStops(points) {
    var pts = points.slice().sort(function (a, b) { return a.ts - b.ts; });
    var stops = [];
    pts.forEach(function (p) {
      var s = stops[stops.length - 1];
      if (s && p.ts - s.to <= 20 * 60000 && distM(s.lat, s.lon, p.lat, p.lon) <= 250) {
        s.to = p.ts; s.n++;
        s.lat = (s.lat * (s.n - 1) + p.lat) / s.n;
        s.lon = (s.lon * (s.n - 1) + p.lon) / s.n;
      } else {
        stops.push({ from: p.ts, to: p.ts, lat: p.lat, lon: p.lon, n: 1 });
      }
    });
    return stops.reverse();
  }

  function drawPath(points) {
    var svg = $('pathsvg'), line = $('pathline');
    if (!svg || !line) return;
    var pts = points.slice().sort(function (a, b) { return a.ts - b.ts; });
    if (pts.length < 2) { show(svg, false); return; }
    if (pts.length > 500) {
      var step = Math.ceil(pts.length / 500), thin = [];
      for (var i = 0; i < pts.length; i += step) thin.push(pts[i]);
      thin.push(pts[pts.length - 1]);
      pts = thin;
    }
    var out = [];
    pts.forEach(function (p) {
      var q = project(p.lat, p.lon);
      if (q.inside) out.push(Math.round(q.x) + ',' + Math.round(q.y));
    });
    if (out.length < 2) { show(svg, false); return; }
    line.setAttribute('points', out.join(' '));
    show(svg, true);
  }


  // A fitted mini-route for the day: the country map is too zoomed out to show a city-sized track.
  function drawRoute(points) {
    var svg = document.getElementById('route');
    var note = document.getElementById('route-note');
    if (!svg) return;
    svg.textContent = '';
    var pts = points.slice().sort(function (a, b) { return a.ts - b.ts; });
    if (pts.length < 2) { show(svg, false); show(note, false); return; }
    var minLat = 90, maxLat = -90, minLon = 180, maxLon = -180, dist = 0;
    for (var i = 0; i < pts.length; i++) {
      minLat = Math.min(minLat, pts[i].lat); maxLat = Math.max(maxLat, pts[i].lat);
      minLon = Math.min(minLon, pts[i].lon); maxLon = Math.max(maxLon, pts[i].lon);
      if (i) dist += distM(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
    }
    var W = 300, H = 168, pad = 18;
    var midLat = (minLat + maxLat) / 2;
    var kx = Math.cos(midLat * Math.PI / 180);
    var lonSpan = Math.max((maxLon - minLon) * kx, 1e-5);
    var latSpan = Math.max(maxLat - minLat, 1e-5);
    var scale = Math.min((W - 2 * pad) / lonSpan, (H - 2 * pad) / latSpan);
    var cx = (minLon + maxLon) / 2, cy = (minLat + maxLat) / 2;
    function px(lon) { return W / 2 + (lon - cx) * kx * scale; }
    function py(lat) { return H / 2 - (lat - cy) * scale; }
    var step = Math.max(1, Math.ceil(pts.length / 240));
    var coords = [];
    for (var j = 0; j < pts.length; j += step) coords.push(px(pts[j].lon).toFixed(1) + ',' + py(pts[j].lat).toFixed(1));
    coords.push(px(pts[pts.length - 1].lon).toFixed(1) + ',' + py(pts[pts.length - 1].lat).toFixed(1));
    var NS = 'http://www.w3.org/2000/svg';
    var line = document.createElementNS(NS, 'polyline');
    line.setAttribute('points', coords.join(' '));
    svg.appendChild(line);
    function dot(p, cls) {
      var c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', px(p.lon).toFixed(1));
      c.setAttribute('cy', py(p.lat).toFixed(1));
      c.setAttribute('r', '4');
      c.setAttribute('class', cls);
      svg.appendChild(c);
    }
    dot(pts[0], 'start');
    dot(pts[pts.length - 1], 'end');
    show(svg, true);
    var km = dist / 1000;
    note.textContent = 'خط السير: ' + (km < 1 ? Math.round(dist) + ' متر' : km.toFixed(1) + ' كم') +
      ' من ' + hhmm(pts[0].ts) + ' لـ ' + hhmm(pts[pts.length - 1].ts) + '.';
    show(note, true);
  }

  function renderHistory(d) {
    var card = $('history');
    var list = $('histlist');
    var note = $('hist-note');
    list.textContent = '';
    if (!d || !d.points.length) { show(card, false); return; }
    var stops = buildStops(d.points);
    if (!stops.length) { show(card, false); return; }
    drawRoute(d.points);
    var shown = 0, lastDay = '';
    stops.forEach(function (s) {
      if (shown >= 40) return;
      shown++;
      var dk = dayKey(s.from);
      if (dk !== lastDay) {
        lastDay = dk;
        var dh = document.createElement('div');
        dh.className = 'histday';
        dh.textContent = dayLabel(s.from);
        list.appendChild(dh);
      }
      var row = document.createElement('div');
      row.className = 'histrow';
      var t = document.createElement('div');
      t.className = 't';
      var mins = Math.round((s.to - s.from) / 60000);
      t.textContent = hhmm(s.from) + (mins >= 2 ? ' — ' + hhmm(s.to) : '');
      var right = document.createElement('div');
      right.className = 'd';
      var link = document.createElement('a');
      link.href = 'https://www.google.com/maps?q=' + s.lat.toFixed(5) + ',' + s.lon.toFixed(5);
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = mins >= 2 ? 'قعد ' + (mins >= 60 ? Math.round(mins / 60) + ' ساعة' : mins + ' دقيقة') : 'مرّ من هنا';
      right.appendChild(link);
      row.appendChild(t);
      row.appendChild(right);
      list.appendChild(row);
    });
    var total = stops.length;
    note.textContent = (cacheOff ? 'السجل المحفوظ على الجهاز متمسوح. اللي تحت ده آخر ١٢ ساعة من القناة بس. ' : '') +
      'السجل من الإشارات المشفّرة اللي عدّت على الجهاز ده: ' + total +
      ' مكان، آخرهم ' + hhmm(stops[0].from) + '. الأقدم بيتشال لوحده لما يكتر.';
    show(card, true);
  }

  /** Why a phone that is clearly alive has no place: the phone tells us, we just say it. */
  function noPlaceText(d) {
    if (d.nf === 'perm') return 'مفيش إذن للموقع';
    if (d.nf === 'gps') return 'الموقع مقفول';
    if (d.alert === 'locoff') return 'الموقع مقفول';
    if (d.nofix) return 'مش لاقي مكان';
    return 'مفيش مكان';
  }

  function fixHint(d) {
    if (!d || d.points.length) return '';
    if (d.nf === 'perm')
      return 'التليفون شغال وبيبعت بطاريته، بس إذن الموقع مش مفتوح للتطبيق. افتح التطبيق على التليفون، ودوس «اسمح بالموقع» واختار «السماح دائمًا».';
    if (d.nf === 'gps' || d.alert === 'locoff')
      return 'التليفون شغال وبيبعت بطاريته، بس الموقع نفسه مقفول على التليفون. شغّل الموقع من شريط الإعدادات السريع، وهيبدأ يبعت مكانه لوحده.';
    return 'التليفون شغال وبيبعت بطاريته، بس مفيش قراءة مكان منه. لو هو جوّه مبنى ممكن ياخد شوية، وشوف الحالة المكتوبة في التطبيق نفسه على التليفون.';
  }

  function render() {
    // the browser's own device: local, first in the list, no round-trip needed
    if (webWatch !== -1 && webLocal) {
      var lid = webDeviceId();
      var local = devices[lid];
      if (!local) { local = { id: lid, name: 'متصفح — أنت', bat: webBat, emails: [], points: [] }; devices[lid] = local; }
      local.name = 'متصفح — أنت';
      if (local.bat < 0 && webBat >= 0) local.bat = webBat;
      var newest = local.points.length ? local.points[local.points.length - 1].ts : 0;
      if (webLocal.ts > newest) local.points.push({ lat: webLocal.lat, lon: webLocal.lon, acc: webLocal.acc, ts: webLocal.ts });
    }
    var hiddenIds = [];
    try { hiddenIds = JSON.parse(localStorage.getItem('fp_hidden') || '[]'); } catch (e) { hiddenIds = []; }
    var ids = Object.keys(devices).filter(function (id) { return hiddenIds.indexOf(id) < 0; })
      .sort(function (a, b) {
        var mine = webDeviceId();
        if (a === mine && webWatch !== -1) return -1;
        if (b === mine && webWatch !== -1) return 1;
        return lastTs(devices[b]) - lastTs(devices[a]);
      });
    var now = Date.now();
    show($('empty'), ids.length === 0);
    show($('devices'), ids.length > 0);

    var list = $('devlist');
    list.textContent = '';
    ids.forEach(function (id) {
      var d = devices[id], t = lastTs(d);
      var b = document.createElement('button');
      b.className = 'dev' + (id === selected ? ' on' : '');
      var pub = (id === webDeviceId() && webPubErr) ? ' • مش بيوصل' : '';
      b.textContent = d.name + ' — ' + (t ? ago(t, now) : noPlaceText(d)) + pub + (d.bat >= 0 ? ' • ' + d.bat + '%' : '');
      b.onclick = function () {
        selected = id;
        wanted = d.name;
        try { localStorage.setItem('fp_wanted', wanted); } catch (e) { }
        render();
      };
      list.appendChild(b);
    });

    var d = selected ? devices[selected] : null;
    var hint = $('fixnote');
    if (!hint && list.parentNode) {
      hint = document.createElement('p');
      hint.className = 'small';
      hint.id = 'fixnote';
      list.parentNode.appendChild(hint);
    }
    if (hint) {
      var htxt = fixHint(d);
      hint.textContent = htxt;
      show(hint, !!htxt);
    }
    var last = d && d.points.length ? d.points[d.points.length - 1] : null;
    var ok = !!(d && last);
    var pickNote = $('picknote');
    if (pickNote) {
      var many = ids.length > 1;
      pickNote.textContent = (!selected && many)
        ? 'فيه أكتر من تليفون على الحساب. اختار التليفون اللي بتدور عليه من اللستة فوق، وهو اللي هيظهر هنا.'
        : '';
      show(pickNote, !!(pickNote.textContent));
    }
    show($('place'), ok);
    if (!ok) return;
    var who = $('f-who');
    if (who) who.textContent = d.name;

    $('when').textContent = (now - last.ts > 600000
      ? 'آخر مكان معروف: التليفون مش بيبعت دلوقتي، وده آخر مكان وصلك ' + ago(last.ts, now) + '.'
      : 'آخر تحديث ' + ago(last.ts, now) + '.');
    var pos = project(last.lat, last.lon);
    var pin = $('pin');
    show(pin, pos.inside);
    if (pos.inside) {
      pin.style.left = ((pos.x / MAP.w) * 100) + '%';
      pin.style.top = ((pos.y / MAP.h) * 100) + '%';
    }
    $('f-coord').textContent = last.lat.toFixed(5) + ', ' + last.lon.toFixed(5);
    $('f-acc').textContent = last.acc ? 'حوالي ' + Math.round(last.acc) + ' متر' : 'مش معروفة';
    $('f-bat').textContent = d.bat >= 0 ? d.bat + '%' : 'مش معروفة';
    $('f-mail').textContent = d.emails.length ? d.emails.join(' • ') : 'مفيش';
    $('gmaps').href = 'https://www.google.com/maps?q=' + last.lat + ',' + last.lon;
    try { if (window.__fpWeather) window.__fpWeather(last.lat, last.lon); } catch (e) { }
    drawPath(d.points);
    renderHistory(d);
  }

  function load() {
    if (!key || !topic) return Promise.resolve();
    return fetch('https://ntfy.sh/' + topic + '/json?poll=1&since=all', { cache: 'no-store' })
      .then(function (r) { return r.text(); }, function () { return ''; })
      .then(function (text) {
        var found = {}, seen = 0, bad = 0, jobs = [];
        var fresh = [];
        (text || '').split('\n').forEach(function (line) {
          if (!line.trim()) return;
          var m;
          try { m = JSON.parse(line); } catch (e) { return; }
          if (m.event !== 'message' || !m.message) return;
          fresh.push({ id: m.id || '', ct: m.message });
        });
        // keep the ciphertext on this device so history and the last place survive the channel's memory
        var merged = cacheOff ? {} : stashCipher(topic, fresh);
        if (cacheOff) { fresh.forEach(function (e) { if (e.id && e.ct) merged[e.id] = e.ct; }); }
        var ids = Object.keys(merged);
        if (fresh.length === 0 && ids.length === 0) return Promise.resolve();
        ids.forEach(function (mid) {
          var ct = merged[mid];
          if (!ct) return;
          seen++;
          jobs.push(openBlob(key, ct).then(function (d) {
            var id = d.id || 'unknown';
            if (!found[id]) found[id] = { id: id, name: d.m || 'تليفون', bat: -1, emails: [], points: [] };
            var dev = found[id];
            if (d.m) dev.name = d.m;
            if (typeof d.bat === 'number') dev.bat = d.bat;
            if (d.nofix) dev.nofix = 1;
            if (typeof d.nf === 'string') dev.nf = d.nf;
            if (typeof d.a === 'string') dev.alert = d.a;
            dev.emails = [d.e1, d.e2, d.e3].filter(function (x) { return typeof x === 'string' && x.length > 0; });
            var dla = (typeof d.lat === 'number') ? d.lat : parseFloat(d.lat);
            var dlo = (typeof d.lon === 'number') ? d.lon : parseFloat(d.lon);
            if (isFinite(dla) && isFinite(dlo)) {
              dev.points.push({ lat: dla, lon: dlo, acc: d.acc || 0, ts: (d.lt || d.t) * 1000 });
            }
          }, function () { bad++; }));
        });
        return Promise.all(jobs).then(function () {
          if (seen > 0 && bad === seen) {
            setError('كلمة السر غلط، أو مفيش تليفون مسجل بكلمة السر دي.');
            return;
          }
          devices = found;
          var ids = Object.keys(found);
          if (wanted) {
            var pick = pickByLabel(found, wanted);
            if (pick) selected = pick;
          }
          if (!selected || !found[selected]) {
            // with several phones, never guess: he picks the one he is looking for
            selected = ids.length === 1 ? ids[0] : '';
          }
          setError('');
          show($('gate'), false);
          show($('resetrow'), true);
          render();
          renderHistory(devices[selected]);
        });
      }, function () {
        setError('مش قادر أوصل للسيرفر. اتأكد من النت وجرب تاني.');
      });
  }

  function unlock() {
    pass = $('pass').value.trim();
    try { if (pass.length >= 8) { show($('webbox'), true); webPrecheck(); } } catch (e) { }
    if (!pass) return;
    var btn = $('unlock');
    btn.disabled = true; btn.textContent = 'بيفتح...';
    setError('');
    deriveKey(pass).then(function (k) { key = k; return topicFor(pass); })
      .then(function (t) { topic = t; return load(); })
      .catch(function () { setError('المتصفح ده مش بيدعم التشفير.'); })
      .then(function () {
        btn.disabled = false; btn.textContent = 'افتح';
        if (onUnlocked && key && topic) { try { onUnlocked(); } catch (e) { } }
      });
  }

  $('unlock').onclick = unlock;
  (function () {
    var a = $('webshare'), b = $('webstop'), f = $('webforget');
    if (a) a.onclick = webStart;
    if (b) b.onclick = webStop;
    if (f) f.onclick = webForget;
    if (a) webButtons(false);
  })();
  $('pass').addEventListener('keydown', function (e) { if (e.key === 'Enter') unlock(); });
  $('reset').onclick = function () {
    $('pass').value = '';
    key = null; topic = ''; devices = {}; selected = ''; pass = '';
    setError('');
    show($('gate'), true);
    show($('resetrow'), false);
    show($('empty'), false);
    show($('devices'), false);
    show($('place'), false);
    show($('history'), false);
    show($('pathsvg'), false);
    show($('route'), false);
    show($('route-note'), false);
  };

  $('histclear').onclick = function () {
    try {
      var all = readCache();
      if (topic) delete all[topic];
      writeCache(all);
    } catch (e) { }
    cacheOff = true;
    devices = {};
    show($('history'), false);
    show($('place'), false);
    show($('pathsvg'), false);
    var note = $('hist-note');
    if (note) note.textContent = 'اتمسح السجل المحفوظ على الجهاز. اللي ظاهر دلوقتي هو آخر ١٢ ساعة من القناة بس، وبيرجع يتسجل من جديد مع أول إشارة.';
    if (key) load();
  };

  setInterval(function () { if (key) render(); }, 1000);
  setInterval(function () { if (key) load(); }, 15000);

  // A download click is the only thing that ever leaves this page besides the ntfy poll.
  var dl = document.querySelector('a.btn-primary');
  if (dl) { dl.setAttribute('href', APK_URL); }
})();


  // ---- weather: sky by time of day and condition, drawn in CSS, loaded off the critical path ----
  (function () {
    var sky = document.getElementById('sky');
    if (!sky) return;
    var elT = document.getElementById('sky-temp');
    var elC = document.getElementById('sky-cond');
    var elP = document.getElementById('sky-place');
    var elR = document.getElementById('w-rain');
    var elW = document.getElementById('w-wind');
    var elK = document.getElementById('w-risk');
    var elSrc = document.getElementById('w-src');
    var API = 'https://api.open-meteo.com/v1/forecast';
    var cur = null;
    var whereLabel = '';
    var lastLoad = 0;

    function partOfDay(h) {
      if (h >= 5 && h < 7) return 'dawn';
      if (h >= 7 && h < 17) return 'day';
      if (h >= 17 && h < 19) return 'dusk';
      return 'night';
    }

    function condClass(code, rainMm) {
      if (code >= 95) return 'storm';
      if (code >= 71 && code <= 86) return 'snow';
      if (code >= 51 && code <= 67) return 'rain';
      if (code >= 80 && code <= 82) return 'rain';
      if (code === 45 || code === 48) return 'fog';
      if (code === 3) return 'cloudy';
      if (code === 2) return 'cloudy';
      if (rainMm > 0) return 'rain';
      return 'clear';
    }

    function condText(code) {
      if (code >= 95) return 'رعد ومطر';
      if (code === 71 || code === 73 || code === 75 || code === 77) return 'تلج';
      if (code === 85 || code === 86) return 'تلج متقطع';
      if (code >= 61 && code <= 65) return 'مطر';
      if (code === 66 || code === 67) return 'مطر متجمد';
      if (code >= 51 && code <= 57) return 'رشة مطر';
      if (code >= 80 && code <= 82) return 'مطر متقطع';
      if (code === 45 || code === 48) return 'شبورة';
      if (code === 3) return 'سحاب';
      if (code === 2) return 'سحاب متفرق';
      if (code === 1) return 'صافي تقريبًا';
      return 'صافي';
    }

    function riskText(t, rainMm, wind) {
      if (rainMm > 0) return 'بتمطر دلوقتي — خلي التليفون بعيد عن الماية.';
      if (t !== null && t >= 43) return 'حر شديد — التليفون ممكن يسخن ويقفل لوحده.';
      if (t !== null && t <= 2) return 'برد قوي — البطارية بتنزل أسرع من العادي.';
      if (wind !== null && wind >= 60) return 'ريح قوية — خد بالك والتليفون في إيدك.';
      return 'مفيش حاجة خطيرة على التليفون دلوقتي.';
    }

    function paint() {
      var part = cur && cur.is_day === 0 ? 'night' : partOfDay(new Date().getHours());
      var cond = cur ? condClass(cur.code, cur.rain) : 'clear';
      sky.className = 'sky ' + part + ' ' + cond;
      if (!cur) {
        elT.textContent = '—';
        elC.textContent = 'بجيب الجو…';
        return;
      }
      elT.textContent = Math.round(cur.temp) + '°';
      elC.textContent = condText(cur.code) + ' • حاسس إنه ' + Math.round(cur.feels) + '°';
      elP.textContent = whereLabel;
      elR.textContent = cur.rain > 0 ? 'أيوه، بتمطر دلوقتي' : 'لأ، مفيش مطر دلوقتي';
      elW.textContent = Math.round(cur.wind) + ' كم/س';
      elK.textContent = riskText(cur.temp, cur.rain, cur.wind);
    }

    function load(lat, lon, label) {
      if (typeof lat !== 'number' || typeof lon !== 'number') return;
      var now = Date.now();
      if (now - lastLoad < 60000 && cur) return;
      lastLoad = now;
      whereLabel = label || '';
      var url = API + '?latitude=' + lat.toFixed(3) + '&longitude=' + lon.toFixed(3) +
                '&current=temperature_2m,apparent_temperature,precipitation,rain,weather_code,cloud_cover,wind_speed_10m,is_day&timezone=auto';
      var done = false;
      var timer = setTimeout(function () { if (!done) fail(); }, 7000);
      function fail() {
        done = true;
        clearTimeout(timer);
        elC.textContent = 'مش قادر أجيب الجو دلوقتي';
        elSrc.textContent = 'الجو مش متاح حالياً. الشكل اللي فوق على وقت اليوم وبس.';
      }
      fetch(url, { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
        if (done) return;
        var c = d && d.current;
        if (!c || typeof c.temperature_2m !== 'number') { fail(); return; }
        done = true;
        clearTimeout(timer);
        cur = {
          temp: c.temperature_2m,
          feels: typeof c.apparent_temperature === 'number' ? c.apparent_temperature : c.temperature_2m,
          code: Number(c.weather_code || 0),
          rain: Number(c.rain || c.precipitation || 0),
          wind: Number(c.wind_speed_10m || 0),
          is_day: Number(c.is_day === undefined ? 1 : c.is_day)
        };
        elSrc.textContent = 'الجو من Open-Meteo، بيتحدث لوحده كل شوية.';
        paint();
      }).catch(fail);
      paint();
    }

    // The place card hands us the phone's decrypted position when it renders.
    window.__fpWeather = function (lat, lon) {
      load(lat, lon, 'جو عند التليفون');
    };

    // Test hook: force a state for screenshots without touching the network.
    window.__fpSky = function (o) {
      cur = {
        temp: o.temp === undefined ? 24 : o.temp,
        feels: o.feels === undefined ? 24 : o.feels,
        code: o.code === undefined ? 0 : o.code,
        rain: o.rain === undefined ? 0 : o.rain,
        wind: o.wind === undefined ? 8 : o.wind,
        is_day: o.is_day === undefined ? 1 : o.is_day
      };
      whereLabel = o.where || '';
      paint();
      if (o.part) {
        var cond = condClass(cur.code, cur.rain);
        sky.className = 'sky ' + o.part + ' ' + cond;
      }
    };

    paint();
    function idle(fn) {
      if ('requestIdleCallback' in window) { requestIdleCallback(fn, { timeout: 2500 }); }
      else { setTimeout(fn, 1500); }
    }
    function startWeather() {
      var shown = document.getElementById('f-who');
      if (shown && shown.textContent && shown.textContent !== '—') return;   // a phone is on screen: use its place
      if (!navigator.geolocation) { elC.textContent = 'مش عارف مكانك'; return; }
      navigator.geolocation.getCurrentPosition(function (pos) {
        load(pos.coords.latitude, pos.coords.longitude, 'جو عندك');
      }, function () {
        if (!cur) {
          elC.textContent = 'مش عارف مكانك';
          elSrc.textContent = 'مش عارف مكانك، فمش هقدر أجيب الجو. لو فتحت تليفون من فوق هتشوف جو مكانه.';
        }
      }, { timeout: 8000, maximumAge: 600000, enableHighAccuracy: false });
    }
    // Inside the site the tracker is a drawer: never ask for the visitor's location until he opens it.
    var wStarted = false;
    function wKick() { if (wStarted) return; wStarted = true; idle(startWeather); }
    if (document.getElementById('drawer')) {
      window.addEventListener('wayn-panel-open', wKick);
      if (window.__waynPanelOpened) wKick();
    } else {
      wKick();
    }
  })();

  // Video: load only after the page has painted, keep the SVG animation as the fallback.
  (function () {
    var vid = document.getElementById('fpvid');
    var fb = document.getElementById('howfallback');
    if (!vid || !fb) return;
    var canPlay = vid.canPlayType && vid.canPlayType('video/mp4; codecs="avc1.42E01E"');
    if (!canPlay) { vid.classList.add('hidden'); return; }
    var started = false;
    function start() {
      if (started) return;
      started = true;
      vid.classList.remove('hidden');
      fb.classList.add('hidden');
      var p = vid.play();
      if (p && p.catch) p.catch(function () { /* autoplay refused: keep it visible, controls let the visitor start it */ });
    }
    var btn = document.getElementById('fpbtn');
    if (btn) {
      btn.addEventListener('click', function () {
        if (vid.paused) { var q = vid.play(); if (q && q.catch) q.catch(function () {}); }
        else { vid.pause(); }
      });
      vid.addEventListener('play', function () { btn.textContent = '\u275A\u275A'; btn.setAttribute('aria-label', 'إيقاف الفيديو'); });
      vid.addEventListener('pause', function () { btn.textContent = '\u25B6'; btn.setAttribute('aria-label', 'تشغيل الفيديو'); });
    }
    vid.addEventListener('error', function () { vid.classList.add('hidden'); fb.classList.remove('hidden'); if (btn) btn.classList.add('hidden'); });
    var src = vid.querySelector('source');
    if (src) src.addEventListener('error', function () { vid.classList.add('hidden'); fb.classList.remove('hidden'); var b2 = document.getElementById('fpbtn'); if (b2) b2.classList.add('hidden'); });
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) { if (e.isIntersecting) { start(); io.disconnect(); } });
      }, { rootMargin: '200px' });
      io.observe(vid);
    } else {
      setTimeout(start, 1200);
    }
  })();

  // ---- email login, device list, on-demand location ----
  (function () {
    var API = 'https://script.google.com/macros/s/AKfycbzXYT2KG5XU5snnDnRUktPio_BPKJzih-dgHRUNxdxkBztBlfNwHj6N1dSTUCuImmiIAA/exec';
    var KEY = 'fp_acct_v1';
    var $ = function (id) { return document.getElementById(id); };

    function show(el, on) { if (el) el.classList.toggle('hidden', !on); }
    function msg(t) { $('acctmsgtext').textContent = t; show($('acctmsg'), !!t); }

    function api(payload) {
      return fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow'
      }).then(function (r) { return r.text(); }).then(function (t) { return JSON.parse(t); });
    }

    function hex(buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    }
    function sha(str) { return crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)); }

    function cmdTopic(pass) { return sha('FindPhone-cmd|' + pass).then(function (h) { return 'fc-' + hex(h).slice(0, 24); }); }
    function dataTopic(pass) { return sha('FindPhone-topic|' + pass).then(function (h) { return 'fp-' + hex(h).slice(0, 24); }); }

    function cmdKey(pass) {
      var enc = new TextEncoder();
      return sha('FindPhone-cmd-key|' + pass).then(function (salt) {
        return crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']).then(function (base) {
          return crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt: new Uint8Array(salt), iterations: 120000, hash: 'SHA-256' },
            base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
        });
      });
    }

    function sendCommand(pass) {
      return Promise.all([cmdTopic(pass), cmdKey(pass)]).then(function (r) {
        var topic = r[0], key = r[1];
        var iv = crypto.getRandomValues(new Uint8Array(12));
        var payload = JSON.stringify({ t: 'loc', ts: Math.floor(Date.now() / 1000), n: hex(crypto.getRandomValues(new Uint8Array(4))) });
        return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(payload)).then(function (ct) {
          var all = new Uint8Array(12 + ct.byteLength);
          all.set(iv, 0);
          all.set(new Uint8Array(ct), 12);
          var b64 = btoa(String.fromCharCode.apply(null, all));
          return fetch('https://ntfy.sh/' + topic, { method: 'POST', body: b64 });
        });
      });
    }

    function dataKey(pass) {
      var enc = new TextEncoder();
      return sha('FindPhone|' + pass).then(function (salt) {
        return crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']).then(function (base) {
          return crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt: new Uint8Array(salt), iterations: 120000, hash: 'SHA-256' },
            base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
        });
      });
    }

    // Lock every phone on this passphrase and put the lost message on its screen.
    function sendLost(pass) {
      return Promise.all([dataTopic(pass), dataKey(pass)]).then(function (r) {
        var topic = r[0], key = r[1];
        var iv = crypto.getRandomValues(new Uint8Array(12));
        var now = Date.now();
        var payload = JSON.stringify({ v: 2, id: 'web-sup', c: 'lost', to: '', at: now, t: Math.floor(now / 1000) });
        return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(payload)).then(function (ct) {
          var all = new Uint8Array(12 + ct.byteLength);
          all.set(iv, 0); all.set(new Uint8Array(ct), 12);
          var b64 = btoa(String.fromCharCode.apply(null, all));
          return fetch('/api/relay', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ topic: topic, body: b64 })
          }).then(function (res) { return res.ok; });
        });
      });
    }

    function newestSeen(pass) {
      return dataTopic(pass).then(function (topic) {
        return fetch('https://ntfy.sh/' + topic + '/json?poll=1&since=10m', { cache: 'no-store' })
          .then(function (r) { return r.text(); })
          .then(function (txt) {
            var newest = 0;
            txt.split('\n').forEach(function (l) {
              if (!l.trim()) return;
              try {
                var m = JSON.parse(l);
                if (m.event === 'message' && m.time && m.time > newest) newest = m.time;
              } catch (e) { }
            });
            return newest;
          });
      });
    }

    function ago(min) {
      if (min === null || min === undefined) return 'لسه مبعتش ولا مرة';
      if (min < 1) return 'آخر إشارة دلوقتي';
      if (min < 60) return 'آخر إشارة قبل ' + min + ' دقيقة';
      var h = Math.round(min / 60);
      if (h < 24) return 'آخر إشارة قبل ' + h + ' ساعة';
      return 'آخر إشارة قبل ' + Math.round(h / 24) + ' يوم';
    }

    function newestTopic(topic) {
      return fetch('https://ntfy.sh/' + topic + '/json?poll=1&since=12h', { cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(function (txt) {
          var newest = 0;
          txt.split('\n').forEach(function (l) {
            if (!l.trim()) return;
            try {
              var m = JSON.parse(l);
              if (m.event === 'message' && m.time && m.time > newest) newest = m.time;
            } catch (e) { }
          });
          return newest;
        });
    }

    function session() {
      try {
        var d = JSON.parse(localStorage.getItem(KEY) || 'null');
        if (d && d.session && d.exp > Date.now()) return d;
      } catch (e) { }
      return null;
    }

    function saveSession(email, sess, exp) {
      localStorage.setItem(KEY, JSON.stringify({ email: email, session: sess, exp: exp }));
    }

    function clearSession() { localStorage.removeItem(KEY); }

    var PHONES = null;
    function loadPhones() {
      if (PHONES) return Promise.resolve(PHONES);
      return fetch('phones.json', { cache: 'force-cache' })
        .then(function (r) { return r.json(); })
        .then(function (d) { PHONES = d; return d; })
        .catch(function () { PHONES = { codes: {}, names: {} }; return PHONES; });
    }

    function normName(s) {
      return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    }

    // Only a model we can name exactly gets a real picture; everything else gets the neutral drawing.
    function resolvePhone(label) {
      var raw = String(label || '').trim();
      var out = { name: raw || 'تليفون', code: '', img: 'phone-fallback.svg' };
      var m = raw.match(/SM-[A-Z]\d{3}[A-Z0-9]*/i);
      if (m) out.code = m[0].toUpperCase();
      var key = out.code ? out.code.slice(0, 7) : '';
      if (PHONES) {
        if (key && PHONES.codes && PHONES.codes[key]) {
          out.name = PHONES.codes[key].name;
          out.img = PHONES.codes[key].img;
        } else if (PHONES.names && PHONES.names[normName(raw)]) {
          out.name = PHONES.names[normName(raw)].name;
          out.img = PHONES.names[normName(raw)].img;
        }
      }
      return out;
    }

    function renderDevices(list) {
      var box = $('acctlist');
      box.textContent = '';
      if (!list.length) {
        var p = document.createElement('p');
        p.className = 'small';
        p.textContent = 'مفيش تليفونات مربوطة بالإيميل ده لسه.';
        box.appendChild(p);
        return;
      }
      loadPhones().then(function () { renderDeviceRows(list); }, function () { renderDeviceRows(list); });
    }

    function renderDeviceRows(list) {
      var box = $('acctlist');
      box.textContent = '';
      list.forEach(function (d) {
        var info = resolvePhone(d.label);
        var row = document.createElement('div');
        row.className = 'devrow';
        var img = document.createElement('img');
        img.className = 'devimg';
        img.alt = info.name;
        img.loading = 'lazy';
        img.src = info.img;
        img.onerror = function () { img.onerror = null; img.src = 'phone-fallback.svg'; };
        var left = document.createElement('div');
        left.className = 'devinfo';
        var nm = document.createElement('div');
        nm.className = 'nm';
        nm.textContent = info.name;
        var sub = document.createElement('div');
        sub.className = 'sub';
        sub.textContent = 'بجيب آخر إشارة...';
        var chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = '…';
        var lockBtn = document.createElement('button');
        lockBtn.type = 'button';
        lockBtn.className = 'go';
        lockBtn.textContent = 'قفل';
        lockBtn.title = 'وضع ضاع: يقفل التليفون ويحط رسالتك على شاشته';
        lockBtn.onclick = function () {
          var pass = ($('reqpass') && $('reqpass').value || '').trim();
          if (pass.length < 8) { alert('اكتب كلمة السر بتاعت التطبيق الأول في الخانة اللي فوق، وبعدها اضغط قفل.'); return; }
          if (!confirm('هيتقفل كل تليفون على كلمة السر دي، وهتظهر رسالة وضع ضاع على شاشته. لو التليفون مفعّل عليه صلاحية مدير الجهاز هيقفل فعلاً، وإلا الرسالة بس. نكمل؟')) return;
          lockBtn.disabled = true; lockBtn.textContent = 'بيبعت...';
          sendLost(pass).then(function (ok) {
            lockBtn.textContent = ok ? 'اتبعت' : 'فشل';
            setTimeout(function () { lockBtn.disabled = false; lockBtn.textContent = 'قفل'; }, 4000);
          }, function () { lockBtn.disabled = false; lockBtn.textContent = 'فشل'; });
        };
        row.appendChild(lockBtn);
        newestTopic(d.data_topic).then(function (t) {
          var age = t ? Math.round(Date.now() / 1000 - t) : null;
          sub.textContent = ago(age);
          if (age === null) { chip.className = 'chip off'; chip.textContent = 'مفيش إشارة'; }
          else if (age <= 600) { chip.className = 'chip on'; chip.textContent = 'بيبعت دلوقتي'; }
          else if (age <= 7200) { chip.className = 'chip warn'; chip.textContent = 'ساكت'; }
          else { chip.className = 'chip off'; chip.textContent = 'واقف'; }
          dashState(d.data_topic, age);
        }, function () {
          sub.textContent = 'مش قادر أقرا آخر إشارة دلوقتي.';
          chip.className = 'chip off'; chip.textContent = 'مش معروف';
          dashState(d.data_topic, null);
        });
        sub.appendChild(chip);
        left.appendChild(nm);
        if (info.code) {
          var cd = document.createElement('div');
          cd.className = 'code';
          cd.textContent = info.code;
          left.appendChild(cd);
        }
        left.appendChild(sub);
        var btn = document.createElement('button');
        btn.className = 'go';
        btn.type = 'button';
        btn.textContent = 'حدد المكان دلوقتي';
        btn.onclick = function () {
          wanted = d.label || '';
          try { localStorage.setItem('fp_wanted', wanted); } catch (e) { }
          var pick = key ? pickByLabel(devices, wanted) : '';
          if (pick) { selected = pick; render(); }
          requestFix(d, btn);
        };
        row.appendChild(img);
        row.appendChild(left);
        row.appendChild(btn);
        box.appendChild(row);
      });
    }

    var dashAges = {};
    function dashState(topic, age) {
      dashAges[topic] = age;
      var bar = $('dashbar');
      if (!bar) return;
      var keys = Object.keys(dashAges);
      var live = 0, silent = 0, dead = 0;
      keys.forEach(function (k) {
        var a = dashAges[k];
        if (a === null) dead++;
        else if (a <= 600) live++;
        else if (a <= 7200) silent++;
        else dead++;
      });
      bar.textContent = '';
      [['الأجهزة', keys.length], ['بيبعتوا دلوقتي', live], ['ساكتين', silent], ['واقفين', dead]].forEach(function (pair) {
        var k = document.createElement('div');
        k.className = 'k';
        var b = document.createElement('b');
        b.textContent = String(pair[1]);
        var sp = document.createElement('span');
        sp.textContent = pair[0];
        k.appendChild(b); k.appendChild(sp);
        bar.appendChild(k);
      });
    }

    function loadDevices() {
      var s = session();
      if (!s) { show($('acctgate'), true); show($('acct'), false); return; }
      api({ action: 'devices', session: s.session }).then(function (r) {
        if (!r.ok) { clearSession(); show($('acctgate'), true); show($('acct'), false); return; }
        show($('acctgate'), false);
        show($('acct'), true);
        show($('logout'), true);
        $('acctwho').textContent = 'مسجل دخول بـ ' + r.email;
        renderDevices(r.devices || []);
      }, function () { msg('مش قادر أوصل للسيرفر. جرب تاني.'); });
    }

    function requestFix(device, btn) {
      btn = btn || document.createElement('button');
      var pass = ($('reqpass').value || '').trim();
      if (!pass) {
        pendingReq = device;
        show($('reqwrap'), true);
        $('reqpass').focus();
        msg('اكتب كلمة السر بتاعت التطبيق تحت. هي اللي بتفتح المكان كمان، وأول ما تكتبها الطلب بيكمّل لوحده.');
        return;
      }
      pendingReq = null;
      var s = session();
      if (!s) { msg('سجّل دخول تاني عشان تقدر تطلب مكان.'); return; }
      var topic = device.data_topic;
      btn.disabled = true;
      btn.textContent = 'بيطلب...';
      msg('');
      var before = 0;
      newestTopic(topic)
        .then(function (t) { before = t; return api({ action: 'request', session: s.session, data_topic: topic }); })
        .then(function (r) {
          if (!r || !r.ok) throw new Error('request');
          btn.textContent = 'مستني رد...';
          msg('وصل الطلب للتليفون. مستني إشارة جديدة منه.');
          var tries = 0;
          var timer = setInterval(function () {
            tries++;
            newestTopic(topic).then(function (now) {
              if (now > before) {
                clearInterval(timer);
                btn.disabled = false;
                btn.textContent = 'حدد المكان دلوقتي';
                var inp = document.getElementById('pass');
                if (inp) inp.value = pass;
                var un = document.getElementById('unlock');
                if (un) un.click();
                msg('وصلت إشارة جديدة من التليفون، والمكان اتحدّث تحت على الخريطة.');
              } else if (tries >= 18) {
                clearInterval(timer);
                btn.disabled = false;
                btn.textContent = 'حدد المكان دلوقتي';
                msg('التليفون مردّش في خلال دقيقة ونص. اتأكد إن التطبيق شغال وإن التليفون على النت.');
              }
            });
          }, 5000);
        })
        .catch(function () {
          btn.disabled = false;
          btn.textContent = 'حدد المكان دلوقتي';
          msg('مش قادر أبعت الطلب. جرب تاني.');
        });
    }

    $('sendcode').onclick = function () {
      var email = ($('email').value || '').trim().toLowerCase();
      if (!email) { msg('اكتب الإيميل الأول.'); return; }
      msg('');
      $('sendcode').disabled = true;
      api({ action: 'login', email: email }).then(function (r) {
        $('sendcode').disabled = false;
        if (!r.ok) {
          msg(r.error === 'too_many_codes' ? 'طلبت كود كتير. استنى شوية وجرب تاني.' : 'مش قادر أبعت الكود دلوقتي.');
          return;
        }
        if (r.sent === false) { msg('مفيش تليفونات مربوطة بالإيميل ده. سجّل التليفون من التطبيق الأول.'); return; }
        show($('codewrap'), true);
        msg('بعتنالك كود على ' + email + '. اكتبه تحت.');
        $('code').focus();
      }, function () { $('sendcode').disabled = false; msg('مش قادر أوصل للسيرفر. جرب تاني.'); });
    };

    $('verifycode').onclick = function () {
      var email = ($('email').value || '').trim().toLowerCase();
      var code = ($('code').value || '').trim();
      if (!code) { msg('اكتب الكود اللي وصلك.'); return; }
      $('verifycode').disabled = true;
      api({ action: 'verify', email: email, code: code }).then(function (r) {
        $('verifycode').disabled = false;
        if (!r.ok) { msg('الكود غلط أو انتهت صلاحيته. اطلب كود جديد.'); return; }
        saveSession(email, r.session, r.expires);
        show($('codewrap'), false);
        msg('');
        loadDevices();
      }, function () { $('verifycode').disabled = false; msg('مش قادر أوصل للسيرفر. جرب تاني.'); });
    };

    $('logout').onclick = function () {
      clearSession();
      show($('acct'), false);
      show($('acctgate'), true);
      msg('');
    };

    onUnlocked = function () {
      if (!pendingReq || !key || !topic || !selected) return;
      var dev = pendingReq;
      pendingReq = null;
      var rp = document.getElementById('reqpass');
      var gp = document.getElementById('pass');
      if (rp && gp) rp.value = gp.value;
      requestFix(dev, null);
    };

    loadDevices();
  })();
