import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, createClient, resetState, startTestServer, type TestServer } from '../helpers/harness';

/**
 * Reconnect behaviour: a dropped client keeps its chat for MATCH_GRACE_MS,
 * and the partner is told what is happening either way.
 */

const GRACE_MS = 800;

let ctx: TestServer;

before(async () => {
  ctx = await startTestServer({ graceMs: GRACE_MS, sweepIntervalMs: 150 });
});

after(async () => {
  await ctx.close();
});

async function pair(): Promise<{ a: Client; b: Client; roomId: string }> {
  const a = await createClient(ctx.url);
  const b = await createClient(ctx.url);
  await a.start();
  await b.start();
  const aMatched = await a.wait('chat:matched');
  await b.wait('chat:matched');
  return { a, b, roomId: aMatched.data.roomId as string };
}

test('a client that reconnects inside the grace period keeps its chat', async () => {
  await resetState();
  const { a, b, roomId } = await pair();

  a.kill();
  const notice = await b.wait('chat:partner:reconnecting');
  assert.equal(notice.data.graceMs, GRACE_MS);

  const returning = await Client.create(ctx.url, { token: a.token });
  await returning.waitConnected();

  const ready = await returning.wait('session:ready');
  assert.equal(ready.data.state, 'chatting');
  assert.equal(ready.data.partnerId, b.userId);
  assert.equal(ready.data.roomId, roomId);
  await b.wait('chat:partner:back');

  const ack = await returning.send('still here');
  assert.equal(ack.ok, true);
  assert.equal((await b.wait('chat:message')).data.text, 'still here');

  returning.close();
  b.close();
});

test('a client that stays away past the grace period is dropped for the partner', async () => {
  await resetState();
  const { a, b } = await pair();

  a.kill();
  await b.wait('chat:partner:reconnecting');

  const left = await b.wait('chat:partner:left', 6000, (d: any) => d.reason === 'timeout');
  assert.equal(left.data.reason, 'timeout');

  const bSession = await ctx.server.engine.getSession(b.userId);
  assert.equal(bSession?.state, 'idle');
  assert.equal(bSession?.partnerId, '');

  // The vanished session is gone from Redis entirely.
  const aSession = await ctx.server.engine.getSession(a.userId);
  assert.equal(aSession, null);

  b.close();
});

test('a duplicate connection replaces the older socket and keeps one session', async () => {
  await resetState();
  const { a, b } = await pair();

  const second = await Client.create(ctx.url, { token: a.token });
  await second.waitConnected();

  const replaced = await a.wait('session:replaced', 5000);
  assert.ok(replaced);

  const ready = await second.wait('session:ready');
  assert.equal(ready.data.state, 'chatting');
  assert.equal(ready.data.partnerId, b.userId);

  // The partner is not told the chat ended, because it did not.
  await b.expectNone('chat:partner:left', 400);

  await second.send('from the second device');
  assert.equal((await b.wait('chat:message')).data.text, 'from the second device');

  second.close();
  b.close();
});
