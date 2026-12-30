/* Socket.IO-shaped adapter over the Supabase transport, so app.js works
 * unchanged in Supabase mode. It emits the same event names the Node build
 * sends, and turns emit() calls into RPCs and broadcasts. */
(function (global) {
  'use strict';

  function create(opts) {
    var handlers = {};
    var chat = null;
    var me = null;

    function fire(event, payload) {
      (handlers[event] || []).forEach(function (cb) {
        try { cb(payload); } catch (err) { console.error(err); }
      });
    }

    function ack(cb, payload) {
      if (typeof cb === 'function') cb(payload || { ok: true });
    }

    chat = global.RandomEgySupabase.create({
      url: opts.url,
      key: opts.key,
      onEvent: function (kind, payload) {
        if (kind === 'ready') {
          me = payload.userId;
          fire('connect');
          fire('session:ready', { userId: me, state: 'idle' });
        } else if (kind === 'waiting') {
          fire('queue:waiting', {
            position: payload.position,
            nextFreeSeconds: payload.nextFreeSeconds,
            waiting: payload.waiting,
            estimate: payload.estimate,
            since: Date.now(),
          });
        } else if (kind === 'remaining') {
          fire('session:remaining', { seconds: payload.seconds });
        } else if (kind === 'matched') {
          fire('chat:matched', {
            roomId: payload.roomId,
            partnerId: payload.partnerId,
            remainingSeconds: payload.remainingSeconds,
            role: 'initiator',
          });
        } else if (kind === 'message') {
          fire('chat:message', { id: 'm' + payload.at, text: payload.text, at: payload.at, from: 'stranger' });
        } else if (kind === 'typing') {
          fire('chat:typing', { typing: !!payload.typing });
        } else if (kind === 'partner-left') {
          fire('chat:partner:left', { reason: 'next' });
        } else if (kind === 'reported') {
          fire('chat:report:received', { reportId: payload.reportId });
        } else if (kind === 'blocked') {
          fire('chat:blocked', {});
        } else if (kind === 'rtc') {
          fire('rtc:signal', { kind: payload.kind, data: payload.data });
        } else if (kind === 'error') {
          fire('chat:error', { code: payload.code || 'ERROR', message: payload.message });
        }
      },
    });

    return {
      start: function () {
        chat.start().catch(function (err) {
          fire('chat:error', { code: 'TRANSPORT', message: err.message });
        });
      },
      on: function (event, cb) {
        (handlers[event] = handlers[event] || []).push(cb);
      },
      emit: function (event, payload, cb) {
        var run = async function () {
          try {
            if (event === 'chat:start' || event === 'chat:next') {
              var out = await chat.next();
              ack(cb, { ok: true, status: out && out.state });
            } else if (event === 'chat:disconnect') {
              await chat.disconnect();
              fire('chat:disconnected', {});
              ack(cb, { ok: true });
            } else if (event === 'chat:message') {
              var text = payload && payload.text ? String(payload.text) : '';
              var verdict = global.RCFilter ? global.RCFilter.checkMessage(text) : { allowed: true };
              if (!verdict.allowed) {
                ack(cb, { ok: false, code: 'MESSAGE_BLOCKED', message: verdict.message });
                return;
              }
              var sent = await chat.send(text);
              ack(cb, { ok: sent, id: 'm' + Date.now() });
            } else if (event === 'chat:typing') {
              await chat.typing(payload && payload.typing);
            } else if (event === 'chat:report') {
              var rep = await chat.report(payload && payload.reason);
              ack(cb, { ok: !!(rep && rep.ok), id: rep && rep.reportId });
            } else if (event === 'chat:block') {
              await chat.block();
              ack(cb, { ok: true });
            } else if (event === 'rtc:signal') {
              await chat.signal(payload && payload.kind, payload && payload.data);
            }
          } catch (err) {
            fire('chat:error', { code: 'TRANSPORT', message: err.message });
            ack(cb, { ok: false, code: 'TRANSPORT' });
          }
        };
        void run();
      },
      userId: function () { return chat.userId; },
      close: function () { void chat.disconnect(); },
    };
  }

  global.RandomEgySocketAdapter = { create: create };
})(window);
