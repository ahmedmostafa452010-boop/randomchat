import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Client,
  createClient,
  cleanState,
  startTestServer,
  waitUntil,
  type TestServer,
} from '../helpers/harness';

let ctx: TestServer;

before(async () => {
  ctx = await startTestServer();
});

// Each test starts from empty Redis/PostgreSQL state.
beforeEach(async () => cleanState(ctx));

after(async () => {
  await ctx.close();
});

async function pair(): Promise<{ a: Client; b: Client; roomId: string }> {
  const a = await createClient(ctx.url);
  const b = await createClient(ctx.url);
  await Promise.all([a.waitConnected(), b.waitConnected()]);
  assert.equal((await a.start()).status, 'queued');
  const bAck = await b.start();
  assert.equal(bAck.status, 'matched');
  const aMatched = await a.wait('chat:matched');
  const bMatched = await b.wait('chat:matched');
  return { a, b, roomId: aMatched.data.roomId as string };
}

test('two waiting clients are paired with each other', async () => {
  const a = await createClient(ctx.url);
  const b = await createClient(ctx.url);
  await Promise.all([a.waitConnected(), b.waitConnected()]);

  const first = await a.start();
  assert.equal(first.status, 'queued');
  await a.wait('queue:waiting');

  const second = await b.start();
  assert.equal(second.status, 'matched');

  const aMatched = await a.wait('chat:matched');
  const bMatched = await b.wait('chat:matched');

  assert.equal(aMatched.data.partnerId, b.userId);
  assert.equal(bMatched.data.partnerId, a.userId);
  assert.equal(aMatched.data.roomId, bMatched.data.roomId);
  assert.equal(bMatched.data.role, 'initiator');
  assert.equal(aMatched.data.role, 'responder');

  const aSession = await ctx.server.engine.getSession(a.userId);
  const bSession = await ctx.server.engine.getSession(b.userId);
  assert.equal(aSession?.state, 'chatting');
  assert.equal(aSession?.partnerId, b.userId);
  assert.equal(bSession?.partnerId, a.userId);

  a.close();
  b.close();
});

test('a lone client waits in the queue and is never matched with itself', async () => {
  const solo = await createClient(ctx.url);

  assert.equal((await solo.start()).status, 'queued');
  await solo.wait('queue:waiting');
  await solo.expectNone('chat:matched', 600);

  // Asking again must not duplicate the queue entry or pair the client with itself.
  assert.equal((await solo.start()).status, 'queued');
  const stats = await ctx.server.engine.stats();
  assert.equal(stats.queued, 1, 'queue must hold exactly one entry for one waiting client');
  assert.equal(stats.activeRooms, 0, 'a single client must never create a room');

  const session = await ctx.server.engine.getSession(solo.userId);
  assert.equal(session?.state, 'queued');
  assert.equal(session?.partnerId, '');

  solo.close();
});

test('a client cannot hold two partners at the same time', async () => {
  const { a, b } = await pair();
  const c = await createClient(ctx.url);

  assert.equal((await c.start()).status, 'queued');

  // b is already chatting with a: asking to match again is refused.
  const ack = await b.start();
  assert.equal(ack.ok, false);
  assert.equal(ack.code, 'ALREADY_CHATTING');
  await b.wait('chat:error', 2000, (d: any) => d.code === 'ALREADY_CHATTING');

  // a is still with b, and c is still waiting alone.
  const aSession = await ctx.server.engine.getSession(a.userId);
  const cSession = await ctx.server.engine.getSession(c.userId);
  assert.equal(aSession?.partnerId, b.userId);
  assert.equal(cSession?.state, 'queued');
  assert.equal(cSession?.partnerId, '');

  a.close();
  b.close();
  c.close();
});

test('next leaves the current partner and matches the next waiting client', async () => {
  const { a, b } = await pair();
  const c = await createClient(ctx.url);
  await c.start();
  await c.wait('queue:waiting');

  const ack = await a.next();
  assert.equal(ack.status, 'matched');

  const bLeft = await b.wait('chat:partner:left');
  assert.equal(bLeft.data.reason, 'next');

  const aMatched = await a.wait('chat:matched', 3000, (d: any) => d.partnerId === c.userId);
  assert.equal(aMatched.data.partnerId, c.userId);
  const cMatched = await c.wait('chat:matched', 3000, (d: any) => d.partnerId === a.userId);
  assert.equal(cMatched.data.partnerId, a.userId);

  const bSession = await ctx.server.engine.getSession(b.userId);
  assert.equal(bSession?.state, 'idle');
  assert.equal(bSession?.partnerId, '');

  a.close();
  b.close();
  c.close();
});

test('disconnect ends the chat for both sides and the partner can queue again', async () => {
  const { a, b } = await pair();

  const ack = await a.disconnectChat();
  assert.equal(ack.ok, true);

  const bLeft = await b.wait('chat:partner:left');
  assert.equal(bLeft.data.reason, 'disconnect');
  await a.wait('chat:disconnected');

  const bSession = await ctx.server.engine.getSession(b.userId);
  assert.equal(bSession?.state, 'idle');

  assert.equal((await b.start()).status, 'queued');
  const bSessionAgain = await ctx.server.engine.getSession(b.userId);
  assert.equal(bSessionAgain?.state, 'queued');

  a.close();
  b.close();
});

test('queue position is reported to waiting clients', async () => {
  const first = await createClient(ctx.url);
  const firstAck = await first.start();
  assert.equal(firstAck.status, 'queued');

  const waiting = await first.wait('queue:waiting');
  assert.equal(waiting.data.position, 0, 'a lone client waits at position 0');

  // A second client takes the waiting slot immediately instead of queueing.
  const second = await createClient(ctx.url);
  const secondAck = await second.start();
  assert.equal(secondAck.status, 'matched');
  await second.expectNone('queue:waiting', 300);
  await first.wait('chat:matched', 3000, (d: any) => d.partnerId === second.userId);

  // With the room gone, the next client is alone in the queue again.
  await first.disconnectChat();
  await second.disconnectChat();
  const third = await createClient(ctx.url);
  assert.equal((await third.start()).status, 'queued');
  const thirdWaiting = await third.wait('queue:waiting');
  assert.equal(thirdWaiting.data.position, 0);

  first.close();
  second.close();
  third.close();
});

test('reconnecting to the server restores the active chat', async () => {
  const { a, b, roomId } = await pair();

  a.kill();
  const reconnecting = await b.wait('chat:partner:reconnecting');
  assert.ok((reconnecting.data.graceMs as number) > 0);

  // Same identity token: this is the same user coming back.
  const returning = await Client.create(ctx.url, { token: a.token });
  await returning.waitConnected();

  const ready = await returning.wait('session:ready');
  assert.equal(ready.data.state, 'chatting');
  assert.equal(ready.data.partnerId, b.userId);
  assert.equal(ready.data.roomId, roomId);

  await b.wait('chat:partner:back');

  await returning.send('back again');
  const delivered = await b.wait('chat:message');
  assert.equal(delivered.data.text, 'back again');

  returning.close();
  b.close();
});

test('server state stays consistent after a burst of churn', async () => {
  const clients: Client[] = [];
  for (let i = 0; i < 6; i += 1) {
    clients.push(await createClient(ctx.url));
  }
  await Promise.all(clients.map((c) => c.start()));

  await waitUntil(
    async () => {
      const stats = await ctx.server.engine.stats();
      return stats.queued === 0 && stats.activeRooms === 3;
    },
    10000,
    'three rooms from six clients',
  );

  const partners = new Map<string, string>();
  for (const client of clients) {
    const matched = await client.wait('chat:matched');
    partners.set(client.userId, matched.data.partnerId as string);
  }

  for (const [userId, partnerId] of partners) {
    assert.notEqual(userId, partnerId, 'a client must never be paired with itself');
    assert.equal(partners.get(partnerId), userId, 'pairing must be symmetric');
  }
  assert.equal(new Set(partners.values()).size, 6, 'every client must have a distinct partner');

  for (const client of clients) client.close();
});
