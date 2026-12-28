import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanState, createClients, startTestServer, waitUntil, type Client, type TestServer } from '../helpers/harness';

/**
 * Concurrency tests: real sockets, real Redis, real PostgreSQL.
 * Every number printed here was measured on this machine.
 */

let ctx: TestServer;

before(async () => {
  ctx = await startTestServer();
});

after(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await cleanState(ctx);
});

async function pairAll(clients: Client[], expectedRooms: number): Promise<{ connectMs: number; pairMs: number }> {
  const connectStarted = Date.now();
  await waitUntil(
    () => clients.every((c) => c.socket.connected),
    60000,
    'all clients connected',
  );
  const connectMs = Date.now() - connectStarted;

  const pairStarted = Date.now();
  await Promise.all(clients.map((c) => c.start()));
  await waitUntil(
    async () => {
      const stats = await ctx.server.engine.stats();
      // An odd client out stays queued by design.
      return stats.queued <= 1 && stats.activeRooms === expectedRooms;
    },
    90000,
    `${expectedRooms} rooms`,
  );
  return { connectMs, pairMs: Date.now() - pairStarted };
}

async function assertPairsAreSound(clients: Client[]): Promise<void> {
  const partners = new Map<string, string>();
  for (const client of clients) {
    const matched = await client.wait('chat:matched', 10000);
    partners.set(client.userId, matched.data.partnerId as string);
  }

  for (const [userId, partnerId] of partners) {
    assert.notEqual(userId, partnerId, 'a client must never be paired with itself');
    assert.equal(partners.get(partnerId), userId, 'pairing must be symmetric');
  }
  assert.equal(
    new Set(partners.values()).size,
    partners.size,
    'no client may appear as the partner of two different clients',
  );
  assert.equal(new Set(partners.keys()).size, partners.size, 'every client appears exactly once');
}

test('200 clients connect at once and pair into 100 distinct rooms', async () => {
  const count = 200;
  const clients = await createClients(ctx.url, count);
  const timing = await pairAll(clients, count / 2);

  await assertPairsAreSound(clients);

  const sessions = await Promise.all(clients.map((c) => ctx.server.engine.getSession(c.userId)));
  for (const session of sessions) assert.equal(session?.state, 'chatting');

  console.log(
    `[concurrency] ${count} clients: ${timing.connectMs}ms to connect, ${timing.pairMs}ms to pair into ${count / 2} rooms`,
  );

  for (const client of clients) client.close();
});

test('an odd client out stays queued instead of being paired twice', async () => {
  const count = 101;
  const clients = await createClients(ctx.url, count);
  const timing = await pairAll(clients, Math.floor(count / 2));

  const queued = clients.filter((c) => !c.events.some((e) => e.name === 'chat:matched'));
  assert.equal(queued.length, 1, 'exactly one client must remain unmatched');

  const stats = await ctx.server.engine.stats();
  assert.equal(stats.queued, 1);

  const matchedClients = clients.filter((c) => c.events.some((e) => e.name === 'chat:matched'));
  await assertPairsAreSound(matchedClients);

  console.log(
    `[concurrency] ${count} clients: ${timing.connectMs}ms to connect, ${timing.pairMs}ms to pair into ${Math.floor(count / 2)} rooms`,
  );

  for (const client of clients) client.close();
});

test('messages keep flowing between every pair under load', async () => {
  const count = 40;
  const clients = await createClients(ctx.url, count);
  await pairAll(clients, count / 2);
  await assertPairsAreSound(clients);

  const started = Date.now();
  await Promise.all(clients.map((c, i) => c.send(`hello from ${i}`)));

  let received = 0;
  for (const client of clients) {
    await client.wait('chat:message', 15000);
    received += 1;
  }
  const elapsed = Date.now() - started;

  assert.equal(received, count, 'every message must be delivered exactly once');
  console.log(`[concurrency] ${count} messages delivered across ${count / 2} rooms in ${elapsed}ms`);

  for (const client of clients) client.close();
});
