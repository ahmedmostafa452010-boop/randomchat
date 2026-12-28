import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanState, createClients, startTestServer, type TestServer } from '../helpers/harness';

/**
 * The free single-instance mode: no Redis, no PostgreSQL. Same handlers, same
 * matching rules, state inside the process. This is what runs on a free host.
 */

let ctx: TestServer;

before(async () => {
  ctx = await startTestServer({ mode: 'memory' });
});

after(async () => {
  await ctx.close();
});

test('health and readiness report memory mode', async () => {
  const health = await (await fetch(`${ctx.url}/healthz`)).json() as any;
  assert.equal(health.status, 'ok');
  assert.equal(health.mode, 'memory');

  const readyRes = await fetch(`${ctx.url}/readyz`);
  assert.equal(readyRes.status, 200);
  const ready = await readyRes.json() as any;
  assert.equal(ready.status, 'ready');
  assert.equal(ready.checks.memory.ok, true);
});

test('twenty clients pair into ten rooms and chat', async () => {
  await cleanState(ctx);
  const clients = await createClients(ctx.url, 20);
  await Promise.all(clients.map((c) => c.start()));

  const partners = new Map<string, string>();
  for (const client of clients) {
    const matched = await client.wait('chat:matched', 10000);
    partners.set(client.userId, matched.data.partnerId as string);
  }

  assert.equal(partners.size, 20);
  for (const [userId, partnerId] of partners) {
    assert.notEqual(userId, partnerId, 'never match yourself');
    assert.equal(partners.get(partnerId), userId, 'pairing is symmetric');
  }
  assert.equal(new Set(partners.values()).size, 20);

  await Promise.all(clients.map((c, i) => c.send(`hello ${i}`)));
  let received = 0;
  for (const client of clients) {
    await client.wait('chat:message', 10000);
    received += 1;
  }
  assert.equal(received, 20);

  const stats = await (await fetch(`${ctx.url}/api/stats`)).json() as any;
  assert.equal(stats.activeRooms, 10);

  for (const client of clients) client.close();
});

test('next and disconnect work in memory mode', async () => {
  await cleanState(ctx);
  const [a, b, c] = await createClients(ctx.url, 3);

  await a.start();
  await b.start();
  await a.wait('chat:matched');
  await c.start();
  await c.wait('queue:waiting');

  assert.equal((await a.next()).status, 'matched');
  await b.wait('chat:partner:left');
  await c.wait('chat:matched', 5000, (d: any) => d.partnerId === a.userId);

  assert.equal((await a.disconnectChat()).ok, true);
  await c.wait('chat:partner:left');

  a.close();
  b.close();
  c.close();
});

test('a session survives a reconnect inside the grace period', async () => {
  await cleanState(ctx);
  const [a, b] = await createClients(ctx.url, 2);
  await a.start();
  await b.start();
  const matched = await a.wait('chat:matched');
  await b.wait('chat:matched');

  a.kill();
  await b.wait('chat:partner:reconnecting');

  const { Client } = await import('../helpers/harness');
  const returning = await Client.create(ctx.url, { token: a.token });
  await returning.waitConnected();
  const ready = await returning.wait('session:ready');
  assert.equal(ready.data.state, 'chatting');
  assert.equal(ready.data.roomId, matched.data.roomId);

  returning.close();
  b.close();
});
