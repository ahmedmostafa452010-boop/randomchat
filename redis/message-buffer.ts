/**
 * Short-lived per-room message buffer.
 *
 * Only used so a report can carry what was actually said. Entries expire on
 * their own (default 24 hours) and are never written to durable storage.
 */

export interface BufferEntry {
  /** Who sent it, so an excerpt reads correctly whichever side reports. */
  from: string;
  text: string;
  at: number;
}

export interface MessageBufferPort {
  append(roomId: string, entry: BufferEntry): Promise<void>;
  recent(roomId: string, limit: number): Promise<BufferEntry[]>;
  clear(roomId: string): Promise<void>;
}

const MAX_ENTRIES = 20;

export class RedisMessageBuffer implements MessageBufferPort {
  constructor(
    private readonly redis: import('./client').RedisClient,
    private readonly prefix: string,
    private readonly ttlSeconds: number,
  ) {}

  private key(roomId: string): string {
    return `${this.prefix}buf:${roomId}`;
  }

  async append(roomId: string, entry: BufferEntry): Promise<void> {
    const key = this.key(roomId);
    await this.redis
      .multi()
      .rpush(key, JSON.stringify(entry))
      .ltrim(key, -MAX_ENTRIES, -1)
      .expire(key, this.ttlSeconds)
      .exec();
  }

  async recent(roomId: string, limit: number): Promise<BufferEntry[]> {
    const raw = await this.redis.lrange(this.key(roomId), -Math.min(limit, MAX_ENTRIES), -1);
    return raw
      .map((item) => {
        try {
          return JSON.parse(item) as BufferEntry;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is BufferEntry => entry !== null);
  }

  async clear(roomId: string): Promise<void> {
    await this.redis.del(this.key(roomId));
  }
}

export class MemoryMessageBuffer implements MessageBufferPort {
  private readonly rooms = new Map<string, { entries: BufferEntry[]; expiresAt: number }>();

  constructor(private readonly ttlSeconds: number) {}

  async append(roomId: string, entry: BufferEntry): Promise<void> {
    const now = Date.now();
    const room = this.rooms.get(roomId);
    if (!room || room.expiresAt <= now) {
      this.rooms.set(roomId, { entries: [entry], expiresAt: now + this.ttlSeconds * 1000 });
      return;
    }
    room.entries.push(entry);
    if (room.entries.length > MAX_ENTRIES) room.entries.splice(0, room.entries.length - MAX_ENTRIES);
    room.expiresAt = now + this.ttlSeconds * 1000;
  }

  async recent(roomId: string, limit: number): Promise<BufferEntry[]> {
    const room = this.rooms.get(roomId);
    if (!room || room.expiresAt <= Date.now()) return [];
    return room.entries.slice(-Math.min(limit, MAX_ENTRIES));
  }

  async clear(roomId: string): Promise<void> {
    this.rooms.delete(roomId);
  }

  /** Drops expired rooms; called by the sweeper. */
  purgeExpired(now = Date.now()): number {
    let removed = 0;
    for (const [roomId, room] of this.rooms) {
      if (room.expiresAt <= now) {
        this.rooms.delete(roomId);
        removed += 1;
      }
    }
    return removed;
  }
}
