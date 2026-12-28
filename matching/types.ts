import { SessionState } from '../config/constants';

/** Everything the matching layer returns to callers. */

export interface SessionSnapshot {
  state: SessionState;
  partnerId: string;
  roomId: string;
  socketId: string;
  nodeId: string;
  since: number;
  seen: number;
}

export interface MatchOutcome {
  status: 'queued' | 'matched' | 'already_chatting';
  partnerId?: string;
  roomId?: string;
}

export interface LeaveOutcome {
  status: 'detached' | 'unqueued' | 'idle' | 'none' | 'stale' | 'reconnecting';
  partnerId?: string;
  roomId?: string;
}

export interface ResumeOutcome {
  status: 'resumed' | 'queued' | 'idle' | 'none';
  partnerId?: string;
  roomId?: string;
}

export interface ExpiredSession {
  userId: string;
  partnerId: string;
  roomId: string;
}

export interface EngineStats {
  online: number;
  queued: number;
  activeRooms: number;
  reconnecting: number;
}

export interface MatchingEngineOptions {
  maxQueueScan: number;
  graceMs: number;
}
