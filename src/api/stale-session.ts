// src/api/stale-session.ts — the one resume-and-retry rule (hermes-agent v1.0.0): this socket does
// not hold the session (`not_found`, or `permission_denied` on `subscription`) → resume the STORED
// id and retry ONCE with the fresh live id. Every other refusal is about the call itself and must
// never be resent blindly.
import { RpcError } from './gatewayClient';

export function needsResume(e: unknown): boolean {
  if (!(e instanceof RpcError)) return false;
  return e.reason === 'not_found' || (e.reason === 'permission_denied' && e.data?.field === 'subscription');
}

export async function withStaleSessionRetry<T>(
  sessionId: string,
  run: (sid: string) => Promise<T>,
  resume: () => Promise<string>,
): Promise<T> {
  try {
    return await run(sessionId);
  } catch (e) {
    if (!needsResume(e)) throw e;
    return run(await resume());
  }
}
