import { randomBytes } from 'node:crypto';
import type { RedisClient } from '../redis/client';
import { keys } from '../redis/keys';
import { SessionState } from '../config/constants';
import type { MatchingPort } from './port';
import type {
  EngineStats,
  ExpiredSession,
  LeaveOutcome,
  MatchOutcome,
  MatchingEngineOptions,
  ResumeOutcome,
  SessionSnapshot,
} from './types';

/**
 * Random matching engine.
 *
 * All state changes happen inside Redis Lua scripts, so they are atomic across
 * every backend instance: two users can never be paired twice, a user can
 * never be paired with themselves, and a user can never be in two chats.
 *
 * Session record (hash field `sessions[userId]`, JSON encoded):
 *   { state, partner, room, socket, node, since, seen }
 */

const LUA_COMMON = `
local function get(id)
  local raw = redis.call('HGET', KEYS[1], id)
  if not raw then return nil end
  return cjson.decode(raw)
end
local function put(id, s)
  redis.call('HSET', KEYS[1], id, cjson.encode(s))
end
`;

/**
 * KEYS: 1 sessions, 2 queue, 3 rooms, 4 online
 * ARGV: 1 userId, 2 socketId, 3 now, 4 nodeId, 5 maxQueueScan, 6 roomSeed
 */
const ENQUEUE = `
${LUA_COMMON}
local me = ARGV[1]
local socketId = ARGV[2]
local now = tonumber(ARGV[3])
local nodeId = ARGV[4]
local maxScan = tonumber(ARGV[5])
local roomSeed = ARGV[6]

local mine = get(me)

if mine and mine.state == 'chatting' then
  local ps = get(mine.partner or '')
  if ps and ps.state == 'chatting' and ps.partner == me then
    return {'already_chatting', mine.partner, mine.room}
  end
  -- partner disappeared: drop the stale pairing and continue as a fresh match attempt
  if mine.room and mine.room ~= '' then redis.call('HDEL', KEYS[3], mine.room) end
  mine.state = 'idle'
  mine.partner = ''
  mine.room = ''
end

-- Drop any earlier queue entry so a user is never queued twice.
redis.call('LREM', KEYS[2], 0, me)

local scanned = 0
while scanned < maxScan do
  local cand = redis.call('LPOP', KEYS[2])
  if not cand then break end
  scanned = scanned + 1
  if cand ~= me then
    local cs = get(cand)
    if cs and cs.state == 'queued' then
      local room = roomSeed .. cand
      put(me, {state='chatting', partner=cand, room=room, socket=socketId, node=nodeId, since=now, seen=now})
      put(cand, {state='chatting', partner=me, room=room, socket=cs.socket, node=cs.node, since=now, seen=now})
      redis.call('HSET', KEYS[3], room, cjson.encode({a=cand, b=me, since=now}))
      redis.call('ZADD', KEYS[4], now, me)
      redis.call('ZADD', KEYS[4], now, cand)
      return {'matched', cand, room}
    end
  end
end

put(me, {state='queued', partner='', room='', socket=socketId, node=nodeId, since=now, seen=now})
redis.call('RPUSH', KEYS[2], me)
redis.call('ZADD', KEYS[4], now, me)
return {'queued', '', ''}
`;

/**
 * Leaves the current chat or the queue.
 * KEYS: 1 sessions, 2 queue, 3 rooms, 4 reconnecting
 * ARGV: 1 userId, 2 now
 */
const LEAVE = `
${LUA_COMMON}
local me = ARGV[1]
local now = tonumber(ARGV[2])

local mine = get(me)
if not mine then return {'none', '', ''} end

if mine.state == 'chatting' or mine.state == 'reconnecting' then
  local partner = mine.partner or ''
  if partner ~= '' then
    local ps = get(partner)
    if ps and ps.partner == me then
      ps.state = 'idle'
      ps.partner = ''
      ps.room = ''
      ps.seen = now
      put(partner, ps)
    end
    redis.call('ZREM', KEYS[4], partner)
  end
  local room = mine.room or ''
  if room ~= '' then redis.call('HDEL', KEYS[3], room) end
  redis.call('ZREM', KEYS[4], me)
  mine.state = 'idle'
  mine.partner = ''
  mine.room = ''
  mine.seen = now
  put(me, mine)
  return {'detached', partner, room}
end

if mine.state == 'queued' then
  redis.call('LREM', KEYS[2], 0, me)
  mine.state = 'idle'
  mine.seen = now
  put(me, mine)
  return {'unqueued', '', ''}
end

mine.state = 'idle'
mine.seen = now
put(me, mine)
return {'idle', '', ''}
`;

/**
 * Called when a socket drops while chatting: hold the room open for a grace
 * period so a fast reconnect keeps the conversation.
 * KEYS: 1 sessions, 2 queue, 3 reconnecting
 * ARGV: 1 userId, 2 now, 3 deadline, 4 socketId
 */
const MARK_RECONNECTING = `
${LUA_COMMON}
local me = ARGV[1]
local now = tonumber(ARGV[2])
local deadline = tonumber(ARGV[3])
local socketId = ARGV[4]

local mine = get(me)
if not mine then return {'none', '', ''} end

-- The socket that dropped is no longer this session's socket (a newer
-- connection replaced it): leave the session untouched.
if mine.socket ~= socketId then return {'stale', '', ''} end

if mine.state == 'chatting' then
  mine.state = 'reconnecting'
  mine.socket = ''
  mine.seen = now
  put(me, mine)
  redis.call('ZADD', KEYS[3], deadline, me)
  return {'reconnecting', mine.partner or '', mine.room or ''}
end

if mine.state == 'queued' then
  redis.call('LREM', KEYS[2], 0, me)
  mine.state = 'idle'
  mine.seen = now
  put(me, mine)
  return {'unqueued', '', ''}
end

mine.seen = now
put(me, mine)
return {'idle', '', ''}
`;

/**
 * Called on connect: restores an existing chat or queue slot for this user.
 * KEYS: 1 sessions, 2 reconnecting
 * ARGV: 1 userId, 2 socketId, 3 nodeId, 4 now
 */
const RESUME = `
${LUA_COMMON}
local me = ARGV[1]
local socketId = ARGV[2]
local nodeId = ARGV[3]
local now = tonumber(ARGV[4])

local mine = get(me)
if not mine then return {'none', '', ''} end

if mine.state == 'chatting' or mine.state == 'reconnecting' then
  local ps = get(mine.partner or '')
  if ps and ps.partner == me then
    mine.state = 'chatting'
    mine.socket = socketId
    mine.node = nodeId
    mine.seen = now
    put(me, mine)
    redis.call('ZREM', KEYS[2], me)
    return {'resumed', mine.partner, mine.room}
  end
  -- partner is gone: nothing to resume
  if mine.room and mine.room ~= '' then redis.call('HDEL', KEYS[3], mine.room) end
  mine.state = 'idle'
  mine.partner = ''
  mine.room = ''
  put(me, mine)
  redis.call('ZREM', KEYS[2], me)
  return {'idle', '', ''}
end

if mine.state == 'queued' then
  mine.socket = socketId
  mine.node = nodeId
  mine.seen = now
  put(me, mine)
  return {'queued', '', ''}
end

mine.socket = socketId
mine.node = nodeId
mine.seen = now
put(me, mine)
return {'idle', '', ''}
`;

/**
 * Sweeper: closes rooms whose owner never came back inside the grace period.
 * Returns a flat list of triples: userId, partnerId, roomId.
 * KEYS: 1 sessions, 2 reconnecting, 3 rooms
 * ARGV: 1 now, 2 limit
 */
const EXPIRE_RECONNECTING = `
${LUA_COMMON}
local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now, 'LIMIT', 0, limit)
local out = {}
for i = 1, #ids do
  local id = ids[i]
  local mine = get(id)
  redis.call('ZREM', KEYS[2], id)
  if mine then
    local partner = mine.partner or ''
    if partner ~= '' then
      local ps = get(partner)
      if ps and ps.partner == id then
        ps.state = 'idle'
        ps.partner = ''
        ps.room = ''
        ps.seen = now
        put(partner, ps)
      end
    end
    local room = mine.room or ''
    if room ~= '' then redis.call('HDEL', KEYS[3], room) end
    redis.call('HDEL', KEYS[1], id)
    out[#out+1] = id
    out[#out+1] = partner
    out[#out+1] = room
  end
end
return out
`;

/**
 * Sweeper: drops presence entries for users that stopped talking to us.
 * Sessions of users that are idle are removed; active ones only lose presence
 * (their socket refreshes it on the next action).
 * KEYS: 1 sessions, 2 online
 * ARGV: 1 cutoff, 2 limit
 */
const PRUNE_ONLINE = `
${LUA_COMMON}
local cutoff = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', cutoff, 'LIMIT', 0, limit)
for i = 1, #ids do
  local id = ids[i]
  local mine = get(id)
  if (not mine) or mine.state == 'idle' then
    redis.call('HDEL', KEYS[1], id)
  end
  redis.call('ZREM', KEYS[2], id)
end
return #ids
`;

/** Atomically reads and clears the per-room message counter. */
const TAKE_MESSAGE_COUNT = `
local v = redis.call('GET', KEYS[1])
redis.call('DEL', KEYS[1])
if not v then return 0 end
return tonumber(v)
`;

type ScriptedRedis = RedisClient & {
  rcEnqueue(...args: (string | number)[]): Promise<string[]>;
  rcLeave(...args: (string | number)[]): Promise<string[]>;
  rcMarkReconnecting(...args: (string | number)[]): Promise<string[]>;
  rcResume(...args: (string | number)[]): Promise<string[]>;
  rcExpireReconnecting(...args: (string | number)[]): Promise<string[]>;
  rcPruneOnline(...args: (string | number)[]): Promise<number>;
  rcTakeMessageCount(...args: (string | number)[]): Promise<number>;
};

function defineScripts(redis: RedisClient): ScriptedRedis {
  const client = redis as ScriptedRedis;
  client.defineCommand('rcEnqueue', { numberOfKeys: 4, lua: ENQUEUE });
  client.defineCommand('rcLeave', { numberOfKeys: 4, lua: LEAVE });
  client.defineCommand('rcMarkReconnecting', { numberOfKeys: 3, lua: MARK_RECONNECTING });
  client.defineCommand('rcResume', { numberOfKeys: 3, lua: RESUME });
  client.defineCommand('rcExpireReconnecting', { numberOfKeys: 3, lua: EXPIRE_RECONNECTING });
  client.defineCommand('rcPruneOnline', { numberOfKeys: 2, lua: PRUNE_ONLINE });
  client.defineCommand('rcTakeMessageCount', { numberOfKeys: 1, lua: TAKE_MESSAGE_COUNT });
  return client;
}

export class MatchingEngine implements MatchingPort {
  private readonly scripted: ScriptedRedis;

  constructor(
    private readonly redis: RedisClient,
    private readonly nodeId: string,
    private readonly options: MatchingEngineOptions,
  ) {
    this.scripted = defineScripts(redis);
  }

  /** Adds the user to the queue, or pairs them immediately with a waiting user. */
  async enqueue(userId: string, socketId: string): Promise<MatchOutcome> {
    const roomSeed = `r_${randomBytes(6).toString('hex')}_`;
    // ioredis' defineCommand adds the key count itself: keys first, then ARGV.
    const raw = await this.scripted.rcEnqueue(
      keys.sessions,
      keys.queue,
      keys.rooms,
      keys.online,
      userId,
      socketId,
      Date.now(),
      this.nodeId,
      this.options.maxQueueScan,
      roomSeed,
    );
    return this.toMatchOutcome(raw);
  }

  async leave(userId: string): Promise<LeaveOutcome> {
    const raw = await this.scripted.rcLeave(
      keys.sessions,
      keys.queue,
      keys.rooms,
      keys.reconnecting,
      userId,
      Date.now(),
    );
    return {
      status: raw[0] as LeaveOutcome['status'],
      partnerId: raw[1] || undefined,
      roomId: raw[2] || undefined,
    };
  }

  async markReconnecting(userId: string, socketId: string): Promise<LeaveOutcome> {
    const raw = await this.scripted.rcMarkReconnecting(
      keys.sessions,
      keys.queue,
      keys.reconnecting,
      userId,
      Date.now(),
      Date.now() + this.options.graceMs,
      socketId,
    );
    return {
      status: raw[0] as LeaveOutcome['status'],
      partnerId: raw[1] || undefined,
      roomId: raw[2] || undefined,
    };
  }

  async resume(userId: string, socketId: string): Promise<ResumeOutcome> {
    const raw = await this.scripted.rcResume(
      keys.sessions,
      keys.reconnecting,
      keys.rooms,
      userId,
      socketId,
      this.nodeId,
      Date.now(),
    );
    return {
      status: raw[0] as ResumeOutcome['status'],
      partnerId: raw[1] || undefined,
      roomId: raw[2] || undefined,
    };
  }

  async expireReconnecting(limit = 200): Promise<ExpiredSession[]> {
    const raw = await this.scripted.rcExpireReconnecting(
      keys.sessions,
      keys.reconnecting,
      keys.rooms,
      Date.now(),
      limit,
    );
    const out: ExpiredSession[] = [];
    for (let i = 0; i + 2 < raw.length; i += 3) {
      out.push({ userId: raw[i], partnerId: raw[i + 1], roomId: raw[i + 2] });
    }
    return out;
  }

  async pruneOnline(cutoff: number, limit = 500): Promise<number> {
    return Number(await this.scripted.rcPruneOnline(keys.sessions, keys.online, cutoff, limit));
  }

  async getSession(userId: string): Promise<SessionSnapshot | null> {
    const raw = await this.redis.hget(keys.sessions, userId);
    if (!raw) return null;
    try {
      // Redis stores compact field names; the rest of the app uses the public shape.
      const stored = JSON.parse(raw) as {
        state: SessionState;
        partner?: string;
        room?: string;
        socket?: string;
        node?: string;
        since?: number;
        seen?: number;
      };
      return {
        state: stored.state,
        partnerId: stored.partner ?? '',
        roomId: stored.room ?? '',
        socketId: stored.socket ?? '',
        nodeId: stored.node ?? '',
        since: stored.since ?? 0,
        seen: stored.seen ?? 0,
      };
    } catch {
      return null;
    }
  }

  /** Refreshes presence so the sweeper keeps this user. */
  async touch(userId: string): Promise<void> {
    await this.redis.zadd(keys.online, Date.now(), userId);
  }

  async queuePosition(userId: string): Promise<number> {
    const pos = (await this.redis.call('LPOS', keys.queue, userId)) as number | null;
    return pos === null || pos === undefined ? -1 : Number(pos);
  }

  async incrementMessageCount(roomId: string): Promise<void> {
    await this.redis.incr(keys.messageCount(roomId));
    await this.redis.expire(keys.messageCount(roomId), 86400);
  }

  async takeMessageCount(roomId: string): Promise<number> {
    if (!roomId) return 0;
    return Number(await this.scripted.rcTakeMessageCount(keys.messageCount(roomId)));
  }

  async stats(): Promise<EngineStats> {
    const [online, queued, activeRooms, reconnecting] = await Promise.all([
      this.redis.zcard(keys.online),
      this.redis.llen(keys.queue),
      this.redis.hlen(keys.rooms),
      this.redis.zcard(keys.reconnecting),
    ]);
    return { online, queued, activeRooms, reconnecting };
  }

  private toMatchOutcome(raw: string[]): MatchOutcome {
    const status = raw[0] as MatchOutcome['status'];
    if (status === 'matched' || status === 'already_chatting') {
      return { status, partnerId: raw[1], roomId: raw[2] };
    }
    return { status: 'queued' };
  }
}

export { SessionState };
