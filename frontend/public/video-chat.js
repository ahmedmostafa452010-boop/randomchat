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

    /* A phone on mobile data cannot hold the bitrate a desktop link can. The
       encoder is capped from the start and then follows what the connection
       actually reports, instead of flooding the uplink until the picture
       freezes. Audio keeps a small guaranteed budget so it never stalls with
       the video. */
    var AUDIO_MAX = 40000;
    var VIDEO_START = 400000;
    var VIDEO_MIN = 120000;
    var VIDEO_MAX = 700000;
    var videoTarget = VIDEO_START;

    var adaptTimer = null;
    var healthTimer = null;
    var lastInFrames = -1;
    var stalledSamples = 0;
    var recovering = false;
    var recoverAttempts = 0;
    var recoverTimer = null;
    var remoteCamOff = false;
    var getRemoteEl = opts.getRemoteElement || function () { return null; };
    var reportedStatus = null;

    function reportStatus(next) {
      if (next === reportedStatus) return;
      reportedStatus = next;
      onStatus(next);
    }

    function supported() {
      return !!(global.RTCPeerConnection && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    function tuneSenders() {
      if (!pc) return;
      pc.getSenders().forEach(function (sender) {
        if (!sender.track) return;
        try {
          var params = sender.getParameters();
          if (!params.encodings || !params.encodings.length) params.encodings = [{}];
          if (sender.track.kind === 'video') {
            params.encodings[0].maxBitrate = videoTarget;
            params.degradationPreference = 'balanced';
          } else {
            params.encodings[0].maxBitrate = AUDIO_MAX;
            params.encodings[0].priority = 'high';
            params.encodings[0].networkPriority = 'high';
          }
          var applied = sender.setParameters(params);
          if (applied && applied.catch) applied.catch(function () {});
        } catch (err) { /* an older browser can refuse; the call still works */ }
      });
    }

    /* Follow the link: aim at 60% of what the path says it can carry, and back
       off further on loss. Only move in meaningful steps, so the picture does
       not pump between sizes. */
    function nextTarget(stats) {
      var target = videoTarget;
      if (stats.available && stats.available > 0) {
        target = Math.min(VIDEO_MAX, Math.max(VIDEO_MIN, Math.round(stats.available * 0.6)));
      }
      if (stats.loss > 0.05) target = Math.max(VIDEO_MIN, Math.round(target * 0.7));
      if (stats.limited === 'bandwidth') target = Math.max(VIDEO_MIN, Math.round(target * 0.8));
      if (stats.limited === 'cpu') target = Math.max(VIDEO_MIN, Math.round(target * 0.85));
      if (Math.abs(target - videoTarget) < 60000) return videoTarget;
      return Math.min(VIDEO_MAX, Math.max(VIDEO_MIN, target));
    }

    async function adapt() {
      if (!pc || pc.connectionState !== 'connected') return;
      var stats;
      try { stats = await pc.getStats(); } catch (err) { return; }
      var sample = { available: null, loss: 0, limited: null, frames: 0, audioFrames: 0 };
      stats.forEach(function (r) {
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.availableOutgoingBitrate) {
          sample.available = r.availableOutgoingBitrate;
        }
        if (r.type === 'remote-inbound-rtp' && r.kind === 'video' && typeof r.fractionLost === 'number') {
          sample.loss = r.fractionLost;
        }
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          sample.limited = r.qualityLimitationReason || null;
        }
        if (r.type === 'inbound-rtp' && r.kind === 'video') sample.frames = r.framesDecoded || 0;
        if (r.type === 'inbound-rtp' && r.kind === 'audio') sample.audioFrames = r.totalAudioEnergy || 0;
      });
      var target = nextTarget(sample);
      if (target !== videoTarget) { videoTarget = target; tuneSenders(); }

      /* a restart that never changed connectionState would otherwise leave the
         page saying "trying to bring the video back" on a working call */
      if (reportedStatus === 'recovering' && pc.connectionState === 'connected' &&
          (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')) {
        reportStatus('connected');
      }

      /* The picture stalling while the connection still says "connected" is the
         freeze people actually see. Keep an eye on decoded frames and on the
         element itself, and recover instead of waiting for the user to give up. */
      var el = getRemoteEl();
      if (el && el.paused) { var played = el.play(); if (played && played.catch) played.catch(function () {}); }
      if (sample.frames === lastInFrames) stalledSamples += 1; else stalledSamples = 0;
      lastInFrames = sample.frames;
      if (stalledSamples >= 2 && !recovering && !remoteCamOff) {
        stalledSamples = 0;
        recover('stalled');
      }
    }

    function startHealth() {
      clearInterval(adaptTimer);
      clearInterval(healthTimer);
      adaptTimer = setInterval(function () { void adapt(); }, 3000);
    }

    function stopHealth() {
      clearInterval(adaptTimer);
      clearInterval(healthTimer);
      adaptTimer = null;
      healthTimer = null;
    }

    /* Rebuild the path without dropping the call: a new ICE generation for both
       sides, negotiated again through the same channel. */
    async function recover(reason) {
      if (!pc || recovering) return;
      if (pc.connectionState === 'closed') return;
      if (recoverAttempts >= 5) { reportStatus('failed'); return; }
      recovering = true;
      recoverAttempts += 1;
      reportStatus('recovering');
      try {
        var offer = await pc.createOffer({ iceRestart: true });
        await pc.setLocalDescription(offer);
        signal('offer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type, restart: true });
        answered = false;
      } catch (err) {
        onError('RECOVER_FAILED', err && err.message);
      }
      setTimeout(function () { recovering = false; }, 4000);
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
        reportStatus(pc.connectionState);
        if (pc.connectionState === 'connected') {
          recoverAttempts = 0;
          startHealth();
        } else if (pc.connectionState === 'disconnected') {
          /* mobile networks drop and come back all the time; give it a few
             seconds before rebuilding the path */
          clearTimeout(recoverTimer);
          recoverTimer = setTimeout(function () { void recover('disconnected'); }, 4000);
        } else if (pc.connectionState === 'failed') {
          void recover('failed');
        }
      };
      pc.oniceconnectionstatechange = function () {
        if (pc.iceConnectionState === 'failed' && !recovering) void recover('ice-failed');
        else if ((pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') &&
                 pc.connectionState === 'connected') {
          /* the path came back (a restart often keeps connectionState as it was,
             so nothing else would clear the "recovering" status) */
          reportStatus('connected');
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
        remoteCamOff = !!(data && data.cam === false);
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
      reportStatus('permission');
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
      reportStatus('preview');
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
      tuneSenders();
      reportStatus('connecting');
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
      stopHealth();
      clearTimeout(recoverTimer);
      recoverTimer = null;
      recovering = false;
      recoverAttempts = 0;
      remoteCamOff = false;
      reportedStatus = null;
      lastInFrames = -1;
      stalledSamples = 0;
      videoTarget = VIDEO_START;
      answered = false;
      pendingIce = [];
      if (pc) { try { pc.close(); } catch (e) {} }
      pc = null;
      remote = null;
      micOn = true;
      camOn = true;
      if (local) local.getTracks().forEach(function (t) { t.enabled = true; });
      reportStatus(local ? 'preview' : 'idle');
    }

    function stop() {
      clearInterval(offerTimer);
      offerTimer = null;
      stopHealth();
      clearTimeout(recoverTimer);
      recoverTimer = null;
      recovering = false;
      recoverAttempts = 0;
      remoteCamOff = false;
      reportedStatus = null;
      lastInFrames = -1;
      stalledSamples = 0;
      videoTarget = VIDEO_START;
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
      recover: function (reason) { return recover(reason || 'manual'); },
      tune: function () { tuneSenders(); return videoTarget; },
      nextTarget: nextTarget,
      videoTarget: function () { return videoTarget; },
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
          target: videoTarget,
        };
      },
    };
  }

  global.createVideoChat = createVideoChat;
})(window);
