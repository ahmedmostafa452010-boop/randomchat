/**
 * Constants that are not environment specific.
 * Anything an operator may want to tune lives in config/env.ts instead.
 */
export const APP_NAME = 'randomchat-server';
export const APP_VERSION = '1.0.0';

/** Redis keys are namespaced so several deployments can share one Redis db. */
export const KEYS = {
  sessions: 'sessions',
  queue: 'queue',
  rooms: 'rooms',
  online: 'online',
  reconnecting: 'reconnecting',
  messageCount: (roomId: string) => `msgs:${roomId}`,
  rateBucket: (scope: string, id: string) => `rl:${scope}:${id}`,
  ipConnections: (ip: string) => `ipc:${ip}`,
  ipConnectRate: (ip: string) => `ipcr:${ip}`,
} as const;

/** Socket.IO room that holds every socket belonging to one user id. */
export const userRoom = (userId: string) => `u:${userId}`;

export enum SessionState {
  Idle = 'idle',
  Queued = 'queued',
  Chatting = 'chatting',
  Reconnecting = 'reconnecting',
}

export const END_REASONS = {
  next: 'next',
  disconnect: 'disconnect',
  partnerNext: 'partner_next',
  partnerDisconnect: 'partner_disconnect',
  timeout: 'timeout',
  shutdown: 'shutdown',
} as const;

export type EndReason = (typeof END_REASONS)[keyof typeof END_REASONS];

/** Every error the API can return to a client. Codes are stable, messages are not. */
export const ERROR_CODES = {
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
  INVALID_TOKEN: 'INVALID_TOKEN',
  RATE_LIMITED: 'RATE_LIMITED',
  TOO_MANY_CONNECTIONS: 'TOO_MANY_CONNECTIONS',
  NOT_CONNECTED: 'NOT_CONNECTED',
  ALREADY_CHATTING: 'ALREADY_CHATTING',
  BANNED: 'BANNED',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
