/* Random EGY - Supabase transport (free-tier mode).
 *
 * Same behaviour as the Socket.IO transport, without a Node server:
 *  - anonymous sign-in per visitor (one identity per browser)
 *  - matching, Next, Disconnect, report, block through the RPCs in
 *    database/supabase/001_realtime_chat.sql (never self, never two partners)
 *  - messages and typing over a Supabase Realtime broadcast channel per room;
 *    nothing is stored
 *  - the same content filter runs before sending and again inside the RPC
 *
 * Usage from app.js:
 *   const chat = RandomEgySupabase.create({ url, key, onEvent });
 *   await chat.start();  chat.next();  chat.send('hi');  chat.disconnect();
 *   chat.report('spam', [{from:'stranger', text:'...'}]);  chat.block();
 */
(function (global) {
  'use strict';

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('failed to load ' + src)); };
      document.head.appendChild(s);
    });
  }

  function create(opts) {
    var url = opts.url;
    var key = opts.key;
    var onEvent = opts.onEvent || function () {};
    var client = null;
    var channel = null;
    var roomId = null;
    var partnerId = null;
    var me = null;
    var excerpt = [];
    var statusTimer = null;

    async function ensureClient() {
      if (client) return client;
      if (!global.supabase) {
        await loadScript('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js');
      }
      client = global.supabase.createClient(url, key, {
        auth: { persistSession: true, autoRefreshToken: true },
      });
      var session = await client.auth.getSession();
      if (!session.data.session) {
        var anon = await client.auth.signInAnonymously();
        if (anon.error) throw new Error('anonymous sign-in failed: ' + anon.error.message);
        session = await client.auth.getSession();
      }
      me = session.data.session.user.id;
      return client;
    }

    async function rpc(name, body) {
      var res = await client.rpc(name, body || {});
      if (res.error) throw new Error(res.error.message);
      return res.data;
    }

    async function joinRoom(id) {
      if (channel) await client.removeChannel(channel);
      roomId = id;
      excerpt = [];
      channel = client.channel('room:' + id, {
        config: { broadcast: { self: false, ack: true }, private: false },
      });
      channel.on('broadcast', { event: 'message' }, function (payload) {
        var msg = payload.payload || {};
        excerpt.push({ from: 'stranger', text: String(msg.text || '').slice(0, 2000) });
        if (excerpt.length > 10) excerpt.shift();
        onEvent('message', msg);
      });
      channel.on('broadcast', { event: 'typing' }, function (payload) {
        onEvent('typing', payload.payload || {});
      });
      channel.on('broadcast', { event: 'leave' }, function () {
        onEvent('partner-left', {});
      });
      channel.on('broadcast', { event: 'rtc' }, function (payload) {
        var msg = payload.payload || {};
        onEvent('rtc', { kind: msg.kind, data: msg.data });
      });
      var status = await new Promise(function (resolve) {
        channel.subscribe(function (state, err) {
          if (state === 'SUBSCRIBED' || state === 'CHANNEL_ERROR' || state === 'TIMED_OUT') {
            resolve({ state: state, error: err && err.message });
          }
        });
      });
      if (status.state !== 'SUBSCRIBED') {
        onEvent('error', { code: 'CHANNEL_' + status.state, message: status.error || '' });
      }
    }

    /* Watchdog: while matched, ask the server every 5 seconds. This keeps the
       caller's heartbeat alive, syncs the countdown to the server's remaining
       time, and releases the user the moment the session ends on the server
       (30 minute cap, partner gone, block). */
    var watch = null;
    function stopWatch() {
      if (watch) clearInterval(watch);
      watch = null;
    }
    function startWatch() {
      stopWatch();
      watch = setInterval(async function () {
        if (!roomId) { stopWatch(); return; }
        try {
          var out = await rpc('chat_session_status');
          if (out && out.state === 'chatting') {
            if (Number.isFinite(out.remainingSeconds)) {
              onEvent('remaining', { seconds: out.remainingSeconds });
            }
          } else if (out) {
            var reason = out.lastEndReason || 'timeout';
            stopWatch();
            if (channel) { try { await client.removeChannel(channel); } catch (e) {} channel = null; }
            roomId = null;
            onEvent('partner-left', { reason: reason });
          }
        } catch (err) { /* a failed poll is not a reason to end the chat */ }
      }, 5000);
    }

    async function start() {
      await ensureClient();
      onEvent('ready', { userId: me });
      return next();
    }

    async function next() {
      await ensureClient();
      /* tell the partner we are leaving before we drop the room, so their side
         ends the call at once instead of waiting for the next status poll */
      if (channel) {
        try { await channel.send({ type: 'broadcast', event: 'leave', payload: {} }); } catch (e) {}
        try { await client.removeChannel(channel); } catch (e) {}
        channel = null;
      }
      stopWatch();
      roomId = null;
      var out = await rpc('chat_next');
      if (!out || out.ok === false) {
        onEvent('error', out || {});
        return out;
      }
      if (out.state === 'chatting') {
        partnerId = out.partnerId || partnerId;
        await joinRoom(out.roomId);
        startWatch();
        onEvent('matched', {
          roomId: out.roomId,
          partnerId: partnerId,
          remainingSeconds: out.remainingSeconds,
        });
      } else {
        onEvent('waiting', { position: out.position, nextFreeSeconds: out.nextFreeSeconds, waiting: out.waiting, estimate: out.estimate });
        pollForMatch();
      }
      return out;
    }

    /* While queued, ask the queue again on a short interval: whoever is waiting
       gets matched as soon as a second person arrives. */
    var poll = null;
    function pollForMatch() {
      if (poll) clearInterval(poll);
      poll = setInterval(async function () {
        try {
          var out = await rpc('chat_join_queue');
          if (out && out.state === 'chatting') {
            clearInterval(poll);
            poll = null;
            partnerId = out.partnerId;
            await joinRoom(out.roomId);
            startWatch();
            onEvent('matched', {
              roomId: out.roomId,
              partnerId: partnerId,
              remainingSeconds: out.remainingSeconds,
            });
          } else if (out) {
            onEvent('waiting', { position: out.position, nextFreeSeconds: out.nextFreeSeconds, waiting: out.waiting, estimate: out.estimate });
          }
        } catch (err) {
          onEvent('error', { code: 'POLL_FAILED', message: err.message });
        }
      }, 1500);
    }

    function stopPolling() {
      if (poll) clearInterval(poll);
      poll = null;
    }

    /* WebRTC signalling: same room channel, no media through the server. */
    async function signal(kind, data) {
      if (!channel) return false;
      await channel.send({ type: 'broadcast', event: 'rtc', payload: { kind: kind, data: data } });
      return true;
    }

    async function send(text) {
      if (!channel || !roomId) return false;
      excerpt.push({ from: 'me', text: String(text).slice(0, 2000) });
      if (excerpt.length > 10) excerpt.shift();
      await channel.send({ type: 'broadcast', event: 'message', payload: { text: text, at: Date.now() } });
      return true;
    }

    async function typing(isTyping) {
      if (channel) await channel.send({ type: 'broadcast', event: 'typing', payload: { typing: !!isTyping } });
    }

    async function disconnect() {
      stopPolling();
      stopWatch();
      await ensureClient();
      if (channel) {
        await channel.send({ type: 'broadcast', event: 'leave', payload: {} });
        await client.removeChannel(channel);
        channel = null;
      }
      roomId = null;
      partnerId = null;
      return rpc('chat_disconnect');
    }

    async function report(reason, note) {
      await ensureClient();
      var out = await rpc('chat_report', { p_reason: reason || 'other', p_note: note || null, p_excerpt: excerpt });
      onEvent('reported', out);
      return out;
    }

    async function block() {
      await ensureClient();
      stopPolling();
      if (channel) {
        await client.removeChannel(channel);
        channel = null;
      }
      var out = await rpc('chat_block');
      roomId = null;
      partnerId = null;
      onEvent('blocked', out);
      return out;
    }

    return {
      start: start,
      next: next,
      send: send,
      typing: typing,
      disconnect: disconnect,
      report: report,
      block: block,
      signal: signal,
      get roomId() { return roomId; },
      get partnerId() { return partnerId; },
      get userId() { return me; },
    };
  }

  global.RandomEgySupabase = { create: create };
})(window);
