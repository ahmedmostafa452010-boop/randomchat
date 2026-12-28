import { env } from './env';

/**
 * Every limit the server enforces, in one object.
 *
 * Production values come from the environment; tests and dedicated instances
 * can override them without touching the environment.
 */
export interface Limits {
  maxConnectionsPerIp: number;
  connectRatePerMin: number;
  httpRatePerMin: number;
  sessionRatePerMin: number;
  msgRatePerSec: number;
  msgRateBurst: number;
  actionRatePerMin: number;
  actionRateBurst: number;
}

export const defaultLimits: Limits = {
  maxConnectionsPerIp: env.MAX_CONNECTIONS_PER_IP,
  connectRatePerMin: env.CONNECT_RATE_PER_MIN,
  httpRatePerMin: env.HTTP_RATE_PER_MIN,
  sessionRatePerMin: env.SESSION_RATE_PER_MIN,
  msgRatePerSec: env.MSG_RATE_PER_SEC,
  msgRateBurst: env.MSG_RATE_BURST,
  actionRatePerMin: env.ACTION_RATE_PER_MIN,
  actionRateBurst: env.ACTION_RATE_BURST,
};

export function loadLimits(overrides: Partial<Limits> = {}): Limits {
  return { ...defaultLimits, ...overrides };
}
