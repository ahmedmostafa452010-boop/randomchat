/** Wire contract between browser clients and this server. */

export interface AckPayload {
  ok: boolean;
  code?: string;
  status?: string;
  roomId?: string;
  partnerId?: string;
  id?: string;
  at?: number;
}

export type AckFn = (response: AckPayload) => void;

export type ReportReasonWire = 'sexual_content' | 'harassment' | 'minor_safety' | 'spam' | 'other';

export interface ClientToServerEvents {
  'chat:start': (payload: { adult?: boolean }, ack?: AckFn) => void;
  'chat:next': (payload: { adult?: boolean }, ack?: AckFn) => void;
  'chat:disconnect': (payload: unknown, ack?: AckFn) => void;
  'chat:message': (payload: { text?: string; clientId?: string }, ack?: AckFn) => void;
  'chat:typing': (payload: { typing?: boolean }) => void;
  'chat:report': (payload: { reason?: ReportReasonWire; note?: string }, ack?: AckFn) => void;
  'chat:block': (payload: unknown, ack?: AckFn) => void;
  'rtc:signal': (payload: { kind?: string; data?: unknown }, ack?: AckFn) => void;
}

export interface ServerToClientEvents {
  'session:ready': (payload: {
    userId: string;
    state: 'idle' | 'queued' | 'chatting' | 'reconnecting';
    partnerId?: string;
    roomId?: string;
  }) => void;
  'session:replaced': () => void;
  'queue:waiting': (payload: { position: number; since: number }) => void;
  'chat:matched': (payload: {
    roomId: string;
    partnerId: string;
    role: 'initiator' | 'responder';
  }) => void;
  'chat:message': (payload: { id: string; text: string; at: number; from: 'stranger' }) => void;
  'chat:typing': (payload: { typing: boolean }) => void;
  'rtc:signal': (payload: { kind: string; data: unknown }) => void;
  'chat:partner:left': (payload: { reason: string; roomId?: string }) => void;
  'chat:partner:reconnecting': (payload: { graceMs: number }) => void;
  'chat:partner:back': (payload: { roomId?: string }) => void;
  'chat:report:received': (payload: { reportId: string }) => void;
  'chat:blocked': (payload: { roomId?: string }) => void;
  'chat:error': (payload: {
    code: string;
    message?: string;
    retryAfterMs?: number;
    partnerId?: string;
    roomId?: string;
  }) => void;
  'chat:disconnected': (payload: { roomId?: string }) => void;
}

export interface SocketData {
  userId: string;
  ip: string;
  connectedAt: number;
  /** Resolves when session setup finished; every handler waits for it. */
  ready?: Promise<void>;
}
