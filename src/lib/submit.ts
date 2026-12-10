// src/lib/submit.ts — `prompt.submit` at hermes-agent v1.0.0, pure with injected I/O.
import { RpcError, type GatewayClient } from '@/api/gatewayClient';
import { withStaleSessionRetry } from '@/api/stale-session';

export interface SubmitDeps {
  call: GatewayClient['call'];
  /** session.resume on the stored id → fresh live id. */
  resumeStored: () => Promise<string>;
}

/** `alreadyDone`: the gateway had finished this submission before, so no turn events will follow:
 * reload history instead of waiting for them. */
export type Submit = (sessionId: string, text: string) => Promise<{ alreadyDone: boolean }>;

/** 128 random bits in hex. An idempotency key, not a secret (React Native has no crypto.randomUUID). */
function newSubmissionId(): string {
  let id = '';
  for (let i = 0; i < 4; i++) id += Math.floor(Math.random() * 0x1_0000_0000).toString(16).padStart(8, '0');
  return id;
}

/**
 * The gateway runs a `submission_id` once, so the same send keeps its id: on the retry after a
 * resume, and when the user sends the same text again after a failure that left the outcome
 * unknown (timeout, dropped socket). A typed refusal means it was not accepted.
 */
export function createSubmitter(deps: SubmitDeps): Submit {
  let unconfirmed: { text: string; id: string } | null = null;
  return async (sessionId, text) => {
    const submission_id = unconfirmed?.text === text ? unconfirmed.id : newSubmissionId();
    try {
      const res = await withStaleSessionRetry(
        sessionId,
        (sid) =>
          deps.call('prompt.submit', {
            session_id: sid,
            text,
            submission_id,
            // queued: never redirects or interrupts a busy session, even if our view of the turn
            // state is stale (spec §5.1).
            queued: true,
            // Every clarify of this turn arrives as the `clarify` server request.
            clarify_batch: true,
          }),
        deps.resumeStored,
      );
      unconfirmed = null;
      return { alreadyDone: 'status' in res && res.status === 'terminal' };
    } catch (e) {
      unconfirmed = e instanceof RpcError && e.reason ? null : { text, id: submission_id };
      throw e;
    }
  };
}
