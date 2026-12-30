import { z } from 'zod';
import { env } from '../config/env';

/** Payload validation for every client -> server event. */

const text = z
  .string()
  .min(1, 'message must not be empty')
  .max(env.MAX_MESSAGE_LENGTH, `message must be at most ${env.MAX_MESSAGE_LENGTH} characters`);

export const messageSchema = z.object({
  text,
  clientId: z.string().max(64).optional(),
});

export const rtcSignalSchema = z.object({
  kind: z.enum(['ready', 'offer', 'answer', 'ice', 'mediastate']),
  data: z.unknown().optional(),
});

export const typingSchema = z.object({
  typing: z.boolean(),
});

export const emptySchema = z.object({}).passthrough().optional();

export const sessionRequestSchema = z.object({
  displayName: z.string().max(64).optional(),
});

/** Removes control characters and normalises whitespace without changing meaning. */
export function sanitizeText(input: string): string {
  return input
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

export function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'payload'}: ${issue.message}` : 'invalid payload';
}
