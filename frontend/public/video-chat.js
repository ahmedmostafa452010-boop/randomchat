/* Random EGY - one to one WebRTC video.
   Signalling rides on the same Supabase realtime channel as the chat, so the
   server never touches media. Nothing is recorded: the streams live only in
   the two browsers and are stopped the moment the session ends. */
(function (global) {
  'use strict';

  var STUN = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];

  /* The relay list (STUN + TURN) comes from our own endpoint, which holds the
     TURN account secret server-side. If it is unavailable, or the free relay
     allowance is spent, calls still try a direct connection on STUN alone. */
  var iceServers = STUN;
  var icePromise = null;
  var relayAvailable = false;

  function loadIce() {
    if (icePromise) return icePromise;
    icePromise = fetch('/api/turn', { headers: { accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (data && Array.isArray(data.iceServers) && data.iceServers.length) {
          var extra = STUN.filter(function (s) {
            return !data.iceServers.some(function (x) { return x.urls === s.urls; });
          });
          iceServers = data.iceServers.concat(extra);
          relayAvailable = !!data.relay;
        }
        return iceServers;
      })
      .catch(function () { return iceServers; });
    return icePromise;
  }

  function createVideoChat(opts) {
    opts = opts || {};
    var signal = opts.signal || function () {};
    var onStatus = opts.onStatus || function () {};
    var onRemote = opts.onRemote || function () {};
    var onError = opts.onError || function () {};
    var onMediaState = opts.onMediaState || function () {};
    var onLocal = opts.onLocal || function () {};

    var pc = null;
    var local = null;
    var remote = null;
    var initiator = false;
    var polite = false;
    var answered = false;
    var offerTimer = null;
    var pendingIce = [];
    var micOn = true;
    var camOn = true;

    function supported() {
      return !!(global.RTCPeerConnection && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    function build() {
      pc = new RTCPeerConnection({ iceServers: iceServers });
      local.getTracks().forEach(function (track) { pc.addTrack(track, local); });

      pc.onicecandidate = function (e) {
        if (e.candidate) signal('ice', e.candidate.toJSON ? e.candidate.toJSON() : e.candidate);
      };
      pc.ontrack = function (e) {
        if (!remote) remote = new MediaStream();
        if (!remote.getTracks().some(function (t) { return t.id === e.track.id; })) {
          remote.addTrack(e.track);
        }
        onRemote({ stream: remote, kind: e.track.kind });
      };
      pc.onconnectionstatechange = function () {
        onStatus(pc.connectionState);
        if (pc.connectionState === 'failed') {
          onStatus('failed');
        }
      };
    }

    async function sendOffer() {
      if (!pc || answered) return;
      try {
        var offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        signal('offer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type });
      } catch (err) {
        onError('OFFER_FAILED', err && err.message);
      }
    }

    function scheduleOffer() {
      clearInterval(offerTimer);
      sendOffer();
      /* the other side may not have joined the room channel yet, so keep
         offering until an answer arrives */
      offerTimer = setInterval(function () {
        if (answered || !pc) { clearInterval(offerTimer); return; }
        sendOffer();
      }, 3000);
    }

    async function flushIce() {
      var queue = pendingIce.slice();
      pendingIce = [];
      for (var i = 0; i < queue.length; i++) {
        try { await pc.addIceCandidate(queue[i]); } catch (err) { /* ignore a bad candidate */ }
      }
    }

    async function handle(kind, data) {
      if (kind === 'ready') {
        if (initiator && !answered) scheduleOffer();
        return;
      }
      if (kind === 'mediastate') {
        onMediaState(data || {});
        return;
      }
      if (!pc) return;
      try {
        if (kind === 'offer') {
          /* both sides can end up offering at the same moment. The polite peer
             (the one that did not start as offerer) rolls back and answers; the
             impolite one keeps its own offer, so exactly one negotiation wins. */
          if (pc.signalingState === 'have-local-offer') {
            if (!polite) return;
            await pc.setLocalDescription({ type: 'rollback' });
          }
          answered = true;
          clearInterval(offerTimer);
          await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
          var answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          signal('answer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type });
          await flushIce();
        } else if (kind === 'answer') {
          /* a late answer to an offer we already replaced must not be applied */
          if (pc.signalingState !== 'have-local-offer') return;
          answered = true;
          clearInterval(offerTimer);
          await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
          await flushIce();
        } else if (kind === 'ice') {
          if (pc.remoteDescription && pc.remoteDescription.type) {
            try { await pc.addIceCandidate(data); } catch (err) { /* stale candidate */ }
          } else {
            pendingIce.push(data);
          }
        }
      } catch (err) {
        onError('SIGNAL_FAILED', err && err.message);
      }
    }

    /* Camera and mic only: this runs the moment video mode is picked, so the
       person sees their own preview while they sit in the queue. */
    async function prepare() {
      if (!supported()) {
        onError('UNSUPPORTED', 'المتصفح ده مش بيدعم مكالمات الفيديو');
        return false;
      }
      if (local && local.getTracks().some(function (t) { return t.readyState === 'live'; })) return true;
      onStatus('permission');
      try {
        local = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        });
      } catch (err) {
        onError('MEDIA_' + ((err && err.name) || 'ERROR'), (err && err.message) || '');
        return false;
      }
      onLocal({ stream: local });
      onStatus('preview');
      await loadIce();
      return true;
    }

    async function start(isInitiator) {
      if (!supported()) {
        onError('UNSUPPORTED', 'المتصفح ده مش بيدعم مكالمات الفيديو');
        return false;
      }
      initiator = !!isInitiator;
      polite = !initiator;
      answered = false;
      pendingIce = [];
      if (!(await prepare())) return false;
      build();
      onStatus('connecting');
      signal('ready', {});
      if (initiator) scheduleOffer();
      return true;
    }

    function setMic(on) {
      micOn = !!on;
      if (local) local.getAudioTracks().forEach(function (t) { t.enabled = micOn; });
      signal('mediastate', { mic: micOn, cam: camOn });
      return micOn;
    }

    function setCam(on) {
      camOn = !!on;
      if (local) local.getVideoTracks().forEach(function (t) { t.enabled = camOn; });
      signal('mediastate', { mic: micOn, cam: camOn });
      return camOn;
    }

    /* End the call but keep the camera and the preview alive. */
    function reset() {
      clearInterval(offerTimer);
      offerTimer = null;
      answered = false;
      pendingIce = [];
      if (pc) { try { pc.close(); } catch (e) {} }
      pc = null;
      remote = null;
      micOn = true;
      camOn = true;
      if (local) local.getTracks().forEach(function (t) { t.enabled = true; });
      onStatus(local ? 'preview' : 'idle');
    }

    function stop() {
      clearInterval(offerTimer);
      offerTimer = null;
      answered = false;
      pendingIce = [];
      if (local) local.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
      if (pc) { try { pc.close(); } catch (e) {} }
      local = null;
      pc = null;
      remote = null;
      micOn = true;
      camOn = true;
    }

    return {
      prepare: prepare,
      reset: reset,
      start: start,
      handle: handle,
      stop: stop,
      setMic: setMic,
      setCam: setCam,
      localStream: function () { return local; },
      remoteStream: function () { return remote; },
      state: function () {
        return {
          connection: pc ? pc.connectionState : 'idle',
          ice: pc ? pc.iceConnectionState : 'idle',
          mic: micOn,
          cam: camOn,
          hasLocal: !!local,
          hasRemote: !!(remote && remote.getVideoTracks().length),
          relay: relayAvailable,
          iceServers: iceServers.length,
        };
      },
    };
  }

  global.createVideoChat = createVideoChat;
})(window);
