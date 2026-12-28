import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { io as ioClient } from 'socket.io-client';
import { createClient, resetState, startTestServer, type TestServer } from '../helpers/harness';
import { verifyToken } from '../../websocket/auth';

let ctx: TestServer;

before(async () => {
  ctx = await startTestServer();
});

after(async () => {
  await ctx.close();
});

test('liveness endpoint answers without touching dependencies', async () => {
  const res = await fetch(`${ctx.url}/healthz`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.status, 'ok');
  assert.equal(body.service, 'randomchat-server');
  assert.ok(body.uptimeSeconds >= 0);
});

test('readiness endpoint reports Redis and PostgreSQL', async () => {
  const res = await fetch(`${ctx.url}/readyz`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.status, 'ready');
  assert.equal(body.checks.redis.ok, true);
  assert.equal(body.checks.database.ok, true);
  assert.ok(typeof body.checks.database.latencyMs === 'number');
});

test('metrics expose live counters', async () => {
  await resetState();
  const res = await fetch(`${ctx.url}/metrics`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(typeof body.online, 'number');
  assert.equal(typeof body.queued, 'number');
  assert.equal(typeof body.activeRooms, 'number');
  assert.equal(typeof body.process.rssMb, 'number');
});

test('session endpoint issues a token that verifies', async () => {
  await resetState();
  const res = await fetch(`${ctx.url}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as any;
  assert.ok(body.userId);
  assert.ok(body.token);

  const verified = verifyToken(body.token);
  assert.equal(verified?.userId, body.userId);
});

test('a socket without a valid token is refused', async () => {
  const bad = ioClient(ctx.url, { auth: { token: 'not-a-real-token' }, transports: ['websocket'], reconnection: false });
  const error = await new Promise<Error>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('expected a connect_error')), 5000);
    bad.on('connect_error', (err) => {
      clearTimeout(timer);
      resolve(err);
    });
    bad.on('connect', () => {
      clearTimeout(timer);
      reject(new Error('a forged token must not connect'));
    });
  });
  assert.equal(error.message, 'INVALID_TOKEN');
  bad.close();
});

test('a socket with a valid token receives its session', async () => {
  const client = await createClient(ctx.url);
  await client.waitConnected();
  const ready = await client.wait('session:ready');
  assert.equal(ready.data.userId, client.userId);
  assert.equal(ready.data.state, 'idle');
  client.close();
});

test('unknown routes return a JSON 404', async () => {
  const res = await fetch(`${ctx.url}/nope`);
  assert.equal(res.status, 404);
  const body = (await res.json()) as any;
  assert.equal(body.error, 'NOT_FOUND');
});

test('stats endpoint reflects connected clients', async () => {
  await resetState();
  const a = await createClient(ctx.url);
  const b = await createClient(ctx.url);
  await a.start();
  await b.start();
  await a.wait('chat:matched');
  await b.wait('chat:matched');

  const res = await fetch(`${ctx.url}/api/stats`);
  const body = (await res.json()) as any;
  assert.equal(body.activeRooms, 1);
  assert.ok(body.online >= 2);

  a.close();
  b.close();
});

test('the session endpoint is rate limited per IP', async () => {
  await resetState();
  const limited = await startTestServer({ mode: 'memory', limits: { sessionRatePerMin: 3 } });
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${limited.url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      statuses.push(res.status);
    }
    assert.ok(statuses.slice(0, 3).every((s) => s === 201), `first three must pass, got ${statuses}`);
    assert.ok(statuses.includes(429), `expected a 429, got ${statuses}`);
  } finally {
    await limited.close();
  }
});

test('connections per IP are capped', async () => {
  await resetState();
  const capped = await startTestServer({ mode: 'memory', limits: { maxConnectionsPerIp: 2 } });
  try {
    const first = await createClient(capped.url);
    const second = await createClient(capped.url);
    await first.waitConnected();
    await second.waitConnected();

    const third = ioClient(capped.url, {
      auth: { token: (await fetch(`${capped.url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }).then((r) => r.json()) as any).token },
      transports: ['websocket'],
      reconnection: false,
    });

    const error = await new Promise<Error>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('expected the third connection to be refused')), 5000);
      third.on('connect_error', (err) => {
        clearTimeout(timer);
        resolve(err);
      });
      third.on('connect', () => {
        clearTimeout(timer);
        reject(new Error('a third connection must not be accepted'));
      });
    });

    assert.equal(error.message, 'TOO_MANY_CONNECTIONS');
    third.close();
    first.close();
    second.close();
  } finally {
    await capped.close();
  }
});
