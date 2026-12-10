// src/api/sessionModel.ts
//
// In-chat (session-scoped) model switch — see
// docs/superpowers/specs/2026-06-20-per-chat-model-design.md (Feature 1).
//
// `session.mutate {operation: 'model'}`, fenced on the session's revision and execution
// generation. The composer pill updates from the resulting `session.info` event (handled in
// chat/[id].tsx); this module only performs the switch and classifies the gateway's reply.
// I/O is injected so it is unit-testable.
import { randomId } from '@/lib/random-id';
import type { SessionState } from '@/lib/session-state';
import { RpcError, type GatewayClient } from './gatewayClient';
import { withStaleSessionRetry } from './stale-session';

export type SwitchOutcome =
  | { kind: 'ok'; model: string | null } // switched; `model` is the resolved id (if returned)
  | { kind: 'confirm'; message: string; token: string } // selection guard — re-call with `confirm: token`
  | { kind: 'deferred' } // a turn is running: applies after it
  | { kind: 'error'; message: string };

const REFUSALS: Record<string, string> = {
  revision_conflict: 'This chat changed while switching. Try again.',
  stale_generation: 'This chat changed while switching. Try again.',
  model_resolution_failed: "The gateway couldn't set up that model.",
};

export async function switchSessionModel(
  call: GatewayClient['call'],
  args: {
    sessionId: string;
    provider: string;
    model: string;
    /** The token of an earlier `confirm` outcome. */
    confirm?: string;
    session: Pick<SessionState, 'get' | 'note'>;
    /** Re-resume the stored session; resolves the fresh live id. */
    resumeSession: () => Promise<string>;
  },
): Promise<SwitchOutcome> {
  let sid = args.sessionId;
  const mutate = (id: string) => {
    sid = id;
    const known = args.session.get(id);
    // Unknown values go as 0; the gateway refuses them with the real ones.
    return call('session.mutate', {
      session_id: id,
      request_id: randomId(),
      expected_revision: known?.revision ?? 0,
      expected_generation: known?.executionGeneration ?? 0,
      operation: 'model',
      payload: { model: args.model, provider: args.provider, ...(args.confirm ? { confirm: args.confirm } : {}) },
    });
  };
  const send = () => withStaleSessionRetry(sid, mutate, args.resumeSession);
  try {
    let res: Awaited<ReturnType<typeof mutate>>;
    try {
      res = await send();
    } catch (e) {
      if (e instanceof RpcError && e.reason === 'revision_conflict') args.session.note(sid, e.data ?? {});
      else if (e instanceof RpcError && e.reason === 'stale_generation') sid = await args.resumeSession();
      else throw e;
      res = await send();
    }
    // The three reply shapes share no discriminant beyond `status`.
    const r: Record<string, unknown> = { ...res };
    if (r.status === 'confirmation_required') {
      return {
        kind: 'confirm',
        message: typeof r.confirm_message === 'string' && r.confirm_message ? r.confirm_message : 'This model may be costly. Switch anyway?',
        token: String(r.confirm ?? ''),
      };
    }
    if (r.status === 'deferred') return { kind: 'deferred' };
    args.session.note(sid, r);
    return { kind: 'ok', model: typeof r.model === 'string' ? r.model : null };
  } catch (e) {
    const reason = e instanceof RpcError ? e.reason : undefined;
    return { kind: 'error', message: REFUSALS[reason ?? ''] ?? (e instanceof Error ? e.message : String(e)) };
  }
}
