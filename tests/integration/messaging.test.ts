import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanState, createClient, startTestServer, type Client, type TestServer } from '../helpers/harness';

let ctx: TestServer;

before(async () => {
  ctx = await startTestServer();
});

beforeEach(async () => cleanState(ctx));

after(async () => {
  await ctx.close();
});

async function pair(): Promise<{ a: Client; b: Client }> {
  const a = await createClient(ctx.url);
  const b = await createClient(ctx.url);
  await Promise.all([a.waitConnected(), b.waitConnected()]);
  await a.start();
  await b.start();
  await a.wait('chat:matched');
  await b.wait('chat:matched');
  return { a, b };
}

test('messages arrive at the partner with ids and in order', async () => {
  const { a, b } = await pair();

  const ack = await a.send('hello there');
  assert.equal(ack.ok, true);
  assert.ok(typeof ack.id === 'string' && ack.id.length > 0);
  assert.ok(typeof ack.at === 'number');

  const received = await b.wait('chat:message');
  assert.equal(received.data.text, 'hello there');
  assert.equal(received.data.id, ack.id);
  assert.equal(received.data.from, 'stranger');

  for (let i = 0; i < 7; i += 1) {
    await a.send(`line ${i}`);
  }
  for (let i = 0; i < 7; i += 1) {
    const message = await b.wait('chat:message', 3000, (d: any) => d.text === `line ${i}`);
    assert.equal(message.data.text, `line ${i}`);
  }

  const texts = b.events.filter((e) => e.name === 'chat:message').map((e) => (e.data as any).text);
  assert.deepEqual(texts, ['hello there', 'line 0', 'line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6']);

  // Nothing was delivered twice.
  assert.equal(new Set(b.events.filter((e) => e.name === 'chat:message').map((e) => (e.data as any).id)).size, texts.length);

  a.close();
  b.close();
});

test('messages flow in both directions', async () => {
  const { a, b } = await pair();

  await a.send('from a');
  await b.send('from b');

  assert.equal((await b.wait('chat:message')).data.text, 'from a');
  assert.equal((await a.wait('chat:message')).data.text, 'from b');

  a.close();
  b.close();
});

test('empty and over-long messages are rejected', async () => {
  const { a, b } = await pair();

  const empty = await a.send('   ');
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'INVALID_PAYLOAD');

  const tooLong = await a.send('x'.repeat(2001));
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'INVALID_PAYLOAD');

  await b.expectNone('chat:message', 300);

  a.close();
  b.close();
});

test('a client that is not in a chat cannot send messages', async () => {
  const lonely = await createClient(ctx.url);
  const ack = await lonely.send('anyone there?');
  assert.equal(ack.ok, false);
  assert.equal(ack.code, 'NOT_CONNECTED');
  await lonely.wait('chat:error', 2000, (d: any) => d.code === 'NOT_CONNECTED');
  lonely.close();
});

test('control characters are stripped before delivery', async () => {
  const { a, b } = await pair();
  await a.send('hi\u0000\u0007 there\u001b');
  const received = await b.wait('chat:message');
  assert.equal(received.data.text, 'hi there');
  a.close();
  b.close();
});

test('message flooding is rate limited', async () => {
  const { a, b } = await pair();

  const acks = [];
  for (let i = 0; i < 20; i += 1) {
    acks.push(await a.send(`flood ${i}`));
  }

  const rejected = acks.filter((ack) => ack.ok === false && ack.code === 'RATE_LIMITED');
  const accepted = acks.filter((ack) => ack.ok === true);
  assert.ok(rejected.length > 0, 'flooding must be rejected at some point');
  assert.ok(accepted.length <= 10, 'no more than the burst allowance may pass');
  await a.wait('chat:error', 2000, (d: any) => d.code === 'RATE_LIMITED');

  // The partner only receives what was accepted.
  const delivered = b.events.filter((e) => e.name === 'chat:message').length;
  assert.equal(delivered, accepted.length);

  a.close();
  b.close();
});
