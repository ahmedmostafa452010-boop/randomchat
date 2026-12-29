import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanState,
  createClient,
  startTestServer,
  type Client,
  type TestServer,
} from '../helpers/harness';

/**
 * Safety layer: 18+ gate, content filter, report with a short-lived excerpt,
 * block, rules page, and the server-side kill switch.
 */

const ADMIN_TOKEN = 'test-admin-token-0123456789';

let ctx: TestServer;

before(async () => {
  ctx = await startTestServer({ adminToken: ADMIN_TOKEN });
});

after(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await cleanState(ctx);
});

async function pair(): Promise<{ a: Client; b: Client; roomId: string }> {
  const a = await createClient(ctx.url);
  const b = await createClient(ctx.url);
  await a.start();
  await b.start();
  const matched = await a.wait('chat:matched');
  await b.wait('chat:matched');
  return { a, b, roomId: matched.data.roomId as string };
}

test('a client cannot enter the queue without confirming 18+', async () => {
  const client = await createClient(ctx.url);

  const ack = await client.startWithoutAge();
  assert.equal(ack.ok, false);
  assert.equal(ack.code, 'AGE_CONFIRMATION_REQUIRED');
  await client.wait('chat:error', 2000, (d: any) => d.code === 'AGE_CONFIRMATION_REQUIRED');

  const stats = await ctx.server.engine.stats();
  assert.equal(stats.queued, 0, 'no queue entry without the age confirmation');
  assert.equal(await ctx.server.engine.getSession(client.userId), null);

  client.close();
});

test('the rules page is served and states the 18+ rule', async () => {
  const res = await fetch(`${ctx.url}/rules`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /18\+/);
  assert.match(body, /sexual content involving minors/i);
  assert.match(body, /24 hours/i);
});

test('profanity and sexual content are refused, not delivered', async () => {
  const { a, b } = await pair();

  const profanity = await a.send('you are a fucking idiot');
  assert.equal(profanity.ok, false);
  assert.equal(profanity.code, 'MESSAGE_BLOCKED');

  const sexual = await a.send('send me nudes');
  assert.equal(sexual.ok, false);
  assert.equal(sexual.code, 'MESSAGE_BLOCKED');

  const minor = await a.send('looking for a teen girl');
  assert.equal(minor.ok, false);
  assert.equal(minor.code, 'MESSAGE_BLOCKED');

  const clean = await a.send('hello, how is your day going?');
  assert.equal(clean.ok, true);

  const delivered = b.events.filter((e) => e.name === 'chat:message');
  assert.equal(delivered.length, 1, 'only the clean message reached the partner');
  assert.equal(delivered[0].data.text, 'hello, how is your day going?');

  a.close();
  b.close();
});

test('obfuscated profanity is still caught', async () => {
  const { a, b } = await pair();
  const ack = await a.send('sh1t  th4t  fu(k');
  // "fu(k" is not matched by the word list; "sh1t" is.
  assert.equal(ack.ok, false);
  assert.equal(ack.code, 'MESSAGE_BLOCKED');
  await b.expectNone('chat:message', 300);
  a.close();
  b.close();
});

test('a report ends the chat and keeps a short-lived excerpt for review', async () => {
  const { a, b, roomId } = await pair();

  await a.send('hello there');
  await b.wait('chat:message');
  await b.send('nice to meet you');
  await a.wait('chat:message');

  const ack = await a.report('harassment', 'kept asking for personal details');
  assert.equal(ack.ok, true);
  assert.ok(typeof ack.id === 'string');

  await a.wait('chat:report:received');
  const left = await b.wait('chat:partner:left');
  assert.equal(left.data.reason, 'reported');

  const res = await fetch(`${ctx.url}/admin/reports`, { headers: { 'x-admin-token': ADMIN_TOKEN } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.count, 1);

  const report = body.reports[0];
  assert.equal(report.roomId, roomId);
  assert.equal(report.reporterId, a.userId);
  assert.equal(report.reportedId, b.userId);
  assert.equal(report.reason, 'harassment');
  assert.ok(Array.isArray(report.excerpt) && report.excerpt.length >= 2, 'the excerpt holds the session messages');
  assert.ok(report.excerpt.some((entry: any) => entry.text === 'nice to meet you'));

  // Retention is 24h by default: expiresAt is about a day after createdAt.
  const hours = (new Date(report.expiresAt).getTime() - new Date(report.createdAt).getTime()) / 3600_000;
  assert.ok(hours > 23.9 && hours < 24.1, `retention was ${hours}h`);

  a.close();
  b.close();
});

test('a blocked user is not matched with the blocker again', async () => {
  const { a, b } = await pair();

  const ack = await a.block();
  assert.equal(ack.ok, true);
  await a.wait('chat:blocked');
  const left = await b.wait('chat:partner:left');
  assert.equal(left.data.reason, 'blocked');

  // Both go back in the queue: they must not be paired with each other.
  a.clearEvents();
  b.clearEvents();
  await a.start();
  await b.start();
  await a.expectNone('chat:matched', 800);
  await b.expectNone('chat:matched', 200);

  const stats = await ctx.server.engine.stats();
  assert.equal(stats.activeRooms, 0, 'the blocked pair never becomes a room');

  a.close();
  b.close();
});

test('admin can kill a session instantly, and the endpoint is protected', async () => {
  const { a, b } = await pair();

  const unauthorized = await fetch(`${ctx.url}/admin/kill`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: a.userId }),
  });
  assert.equal(unauthorized.status, 401);

  const res = await fetch(`${ctx.url}/admin/kill`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': ADMIN_TOKEN },
    body: JSON.stringify({ userId: a.userId }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.partnerId, b.userId);

  const left = await b.wait('chat:partner:left');
  assert.equal(left.data.reason, 'moderator');

  const session = await ctx.server.engine.getSession(a.userId);
  assert.equal(session?.state, 'idle');

  b.close();
  a.close();
});

test('admin kill works in memory mode too', async () => {
  const memory = await startTestServer({ mode: 'memory', adminToken: ADMIN_TOKEN });
  try {
    const a = await createClient(memory.url);
    const b = await createClient(memory.url);
    await a.start();
    await b.start();
    await a.wait('chat:matched');
    await b.wait('chat:matched');

    const res = await fetch(`${memory.url}/admin/kill`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-token': ADMIN_TOKEN },
      body: JSON.stringify({ userId: a.userId }),
    });
    assert.equal(res.status, 200);
    const left = await b.wait('chat:partner:left');
    assert.equal(left.data.reason, 'moderator');

    a.close();
    b.close();
  } finally {
    await memory.close();
  }
});

test('a report in memory mode still carries the excerpt', async () => {
  const memory = await startTestServer({ mode: 'memory', adminToken: ADMIN_TOKEN });
  try {
    const a = await createClient(memory.url);
    const b = await createClient(memory.url);
    await a.start();
    await b.start();
    await a.wait('chat:matched');
    await b.wait('chat:matched');

    await a.send('first line');
    await b.wait('chat:message');

    const ack = await a.report('spam');
    assert.equal(ack.ok, true);

    const res = await fetch(`${memory.url}/admin/reports`, { headers: { 'x-admin-token': ADMIN_TOKEN } });
    const body = (await res.json()) as any;
    assert.equal(body.count, 1);
    assert.ok(body.reports[0].excerpt.some((entry: any) => entry.text === 'first line'));

    a.close();
    b.close();
  } finally {
    await memory.close();
  }
});
