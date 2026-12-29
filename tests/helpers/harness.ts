import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';
import { buildServer, type RunningServer, type ServerOptions } from '../../backend/server';
import { env } from '../../config/env';
import { createRedisClient } from '../../redis/client';
import { pool } from '../../database/pool';
import { issueToken, newUserId } from '../../websocket/auth';
import type { Limits } from '../../config/limits';

/**
 * Test harness: starts a real server (real Redis, real PostgreSQL), creates
 * real socket.io clients, and buffers every event so tests never race the
 * network.
 */

export interface TestServer {
  server: RunningServer;
  url: string;
  close: () => Promise<void>;
}

export async function resetState(): Promise<void> {
  // Let sockets closed by the previous test fire their disconnect handlers
  // before the state they write to is wiped.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const redis = createRedisClient('test-reset');
  try {
    await redis.flushdb();
  } finally {
    await redis.quit();
  }
  await pool.query('truncate table chat_sessions restart identity cascade');
  await pool.query('truncate table users cascade');
  // Moderation tables exist once 002_moderation has run.
  await pool.query('truncate table reports, blocks').catch(() => undefined);
}

/**
 * Test servers allow many connections from one IP: every client in a test
 * comes from 127.0.0.1, so production IP limits would otherwise throttle the
 * harness itself. Limit behaviour is covered by its own test.
 */
const testLimits: Partial<Limits> = {
  maxConnectionsPerIp: 5000,
  connectRatePerMin: 100000,
  httpRatePerMin: 100000,
  sessionRatePerMin: 100000,
};

export async function startTestServer(options: Partial<ServerOptions> = {}): Promise<TestServer> {
  await resetState();
  const server = await buildServer({
    port: 0,
    host: '127.0.0.1',
    runMigrations: true,
    ...options,
    limits: { ...testLimits, ...(options.limits ?? {}) },
  });
  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    close: async () => {
      await server.close();
    },
  };
}

/**
 * Drops every live socket on the server and then wipes Redis/PostgreSQL, so a
 * test never inherits a queue entry or a chat from the test before it.
 */
export async function cleanState(server: TestServer): Promise<void> {
  server.server.io.disconnectSockets(true);
  // Give every disconnect handler time to finish writing its session state.
  await new Promise((resolve) => setTimeout(resolve, 900));
  await resetState();
}

export interface BufferedEvent {
  name: string;
  // Test-side payloads are asserted ad hoc; typing them per event would add
  // noise without adding safety here.
  data: any;
}

export class Client {
  readonly socket: ClientSocket;
  readonly events: BufferedEvent[] = [];
  readonly userId: string;
  readonly token: string;
  private waiters: Array<{
    predicate: (event: BufferedEvent) => boolean;
    resolve: (event: BufferedEvent) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  private constructor(socket: ClientSocket, userId: string, token: string) {
    this.socket = socket;
    this.userId = userId;
    this.token = token;
  }

  static async create(url: string, opts: { token?: string; userId?: string } = {}): Promise<Client> {
    let token = opts.token;
    let userId = opts.userId ?? (token ? token.split('.')[0] : undefined);
    if (!token) {
      const res = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) throw new Error(`session request failed: ${res.status}`);
      const body = (await res.json()) as { userId: string; token: string };
      token = body.token;
      userId = body.userId;
    }

    const socket = ioClient(url, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });

    const client = new Client(socket, userId as string, token as string);
    const names = [
      'session:ready',
      'session:replaced',
      'queue:waiting',
      'chat:matched',
      'chat:message',
      'chat:typing',
      'chat:partner:left',
      'chat:partner:reconnecting',
      'chat:partner:back',
      'chat:error',
      'chat:disconnected',
      'chat:report:received',
      'chat:blocked',
    ];
    for (const name of names) {
      socket.on(name, (data: unknown) => client.push({ name, data: data as any }));
    }
    return client;
  }

  private push(event: BufferedEvent): void {
    this.events.push(event);
    const stillWaiting: typeof this.waiters = [];
    for (const waiter of this.waiters) {
      if (waiter.predicate(event)) {
        clearTimeout(waiter.timer);
        waiter.resolve(event);
      } else {
        stillWaiting.push(waiter);
      }
    }
    this.waiters = stillWaiting;
  }

  /** Forgets buffered events so a later assertion only sees what comes next. */
  clearEvents(): void {
    this.events.length = 0;
  }

  /** Waits for an event, including one that already arrived. */
  wait(name: string, timeoutMs = 5000, matcher?: (data: any) => boolean): Promise<BufferedEvent> {
    const predicate = (event: BufferedEvent) =>
      event.name === name && (!matcher || matcher(event.data));

    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise<BufferedEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new Error(`${this.userId.slice(0, 8)} timed out waiting for "${name}"`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  /** Asserts that an event does not arrive within the window. */
  async expectNone(name: string, windowMs = 400, matcher?: (data: any) => boolean): Promise<void> {
    const predicate = (event: BufferedEvent) => event.name === name && (!matcher || matcher(event.data));
    if (this.events.some(predicate)) throw new Error(`unexpected "${name}" event`);
    try {
      const event = await this.wait(name, windowMs, matcher);
      throw new Error(`unexpected "${name}" event: ${JSON.stringify(event.data)}`);
    } catch (err) {
      if (!(err as Error).message.includes('timed out')) throw err;
    }
  }

  async waitConnected(): Promise<void> {
    if (this.socket.connected) {
      await this.wait('session:ready').catch(() => undefined);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('socket did not connect')), 5000);
      this.socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.once('connect_error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  async start(): Promise<any> {
    return this.emitWithAck('chat:start', { adult: true });
  }

  /** Starts without the 18+ confirmation (should be refused). */
  async startWithoutAge(): Promise<any> {
    return this.emitWithAck('chat:start', {});
  }

  async next(): Promise<any> {
    return this.emitWithAck('chat:next', { adult: true });
  }

  async report(reason: string, note?: string): Promise<any> {
    return this.emitWithAck('chat:report', { reason, note });
  }

  async block(): Promise<any> {
    return this.emitWithAck('chat:block', {});
  }

  async disconnectChat(): Promise<any> {
    return this.emitWithAck('chat:disconnect', {});
  }

  async send(text: string): Promise<any> {
    return this.emitWithAck('chat:message', { text });
  }

  emitWithAck(event: string, payload: unknown, timeoutMs = 10000): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`ack timeout for ${event}`)), timeoutMs);
      this.socket.emit(event as never, payload as never, (ack: unknown) => {
        clearTimeout(timer);
        resolve(ack);
      });
    });
  }

  /** Cuts the connection the way a lost network does (no clean disconnect). */
  kill(): void {
    this.socket.io.engine?.close();
    this.socket.close();
  }

  close(): void {
    this.socket.removeAllListeners();
    this.socket.close();
  }
}

/** Waits until `check` returns true or the timeout elapses. */
export async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** A connected client with a locally issued identity token (skips the /api/session HTTP call). */
export async function createClient(url: string): Promise<Client> {
  const userId = newUserId();
  const client = await Client.create(url, { token: issueToken(userId), userId });
  await client.waitConnected();
  return client;
}

/** Creates `count` connected clients. */
export async function createClients(url: string, count: number): Promise<Client[]> {
  return Promise.all(Array.from({ length: count }, () => createClient(url)));
}

export const testEnv = env;
