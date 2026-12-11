// src/lib/turn-commands.ts
//
// Stop and steer decisions (spec §5.3), pure with injected I/O. The chat screen supplies the
// gateway call, the turn dispatch and the reconnect trigger; nothing here touches React.
import { RpcError, type GatewayClient } from '@/api/gatewayClient';
import { withStaleSessionRetry } from '@/api/stale-session'; // A: the one 4001 rule (resume + retry once)
import type { Submitter } from './submit';
import type { CompleteStatus, TurnAction, TurnState } from './turn-controller';

export const STOP_FALLBACK_MS = 15_000;

export interface TurnCommandDeps {
  call: GatewayClient['call'];
  /** The chat's one submitter, shared with the composer. */
  submitter: Pick<Submitter, 'send' | 'queuedAdmission'>;
  dispatch: (a: TurnAction) => void;
  liveSessionId: () => string | null;
  /** The session's current execution generation (the transport's record). Stop and steer name it,
   *  so they can never act on a turn the user has not seen. */
  generation: (sessionId: string) => number | undefined;
  turnState: () => TurnState;
  /** A's `ChatTransport.resumeStored()`: `session.resume` on the stored id over the current socket;
   *  updates the live id + seeds the store; resolves the fresh live id. */
  resumeStored: () => Promise<string>;
  reconnect: (trigger: 'stop-timeout') => Promise<void>;
  /** Replace the transcript with the stored one. */
  reloadHistory: () => Promise<void>;
  /** setTimeout wrapper returning a canceller (injected for tests). */
  setTimer: (fn: () => void, ms: number) => () => void;
}

export type StopOutcome = { ok: true } | { ok: false; message: string };
export type SteerOutcome = { kind: 'steered' } | { kind: 'submitted' } | { kind: 'error'; message: string };

export interface TurnCommands {
  stop(): Promise<StopOutcome>;
  steer(text: string): Promise<SteerOutcome>;
  dispose(): void;
}

const isStale = (e: unknown) => e instanceof RpcError && e.reason === 'stale_generation';

function messageOf(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

/** Failed steer: its text goes back in the input, ahead of anything typed since. */
export function restoreSteerText(current: string, failed: string): string {
  return current.trim() ? `${failed}\n${current}` : failed;
}

/** `message.complete` side effects: "Stopped" marker on interrupt; success haptic only for a live
 *  (non-replayed) normal completion (spec §5.1, review m16). `status` is A's `CompleteStatus`,
 *  never null — `completeStatus()` always resolves to a concrete status (F9). */
export function completionEffects(
  status: CompleteStatus,
  replayed: boolean,
): { stoppedMarker: boolean; successHaptic: boolean } {
  return { stoppedMarker: status === 'interrupted', successHaptic: status === 'complete' && !replayed };
}

export function createTurnCommands(deps: TurnCommandDeps): TurnCommands {
  let cancelFallback: (() => void) | null = null;
  const clearFallback = () => {
    cancelFallback?.();
    cancelFallback = null;
  };

  function liveId(): string {
    const id = deps.liveSessionId();
    if (!id) throw new Error('Not connected.');
    return id;
  }

  /** Run `op` on the live id; a 4001 resumes the stored id and retries ONCE on the fresh id (A's rule). */
  function onLiveSession<T>(op: (sid: string) => Promise<T>): Promise<T> {
    return withStaleSessionRetry(liveId(), op, deps.resumeStored);
  }

  async function submitQueued(text: string): Promise<void> {
    const { alreadyDone } = await deps.submitter.send(liveId(), text);
    if (alreadyDone) await deps.reloadHistory();
    else deps.dispatch({ type: 'submit.sent' });
  }

  async function interruptTurn(sid: string): Promise<void> {
    // An unknown generation is sent as 0, which the gateway refuses as stale: we then resume.
    const interrupt = (id: string) =>
      deps.call('session.interrupt', { session_id: id, execution_generation: deps.generation(id) ?? 0 });
    try {
      // The result is ignored: it succeeds for an idle session too.
      await withStaleSessionRetry(sid, interrupt, deps.resumeStored);
    } catch (e) {
      if (!isStale(e)) throw e;
      const fresh = await deps.resumeStored(); // re-seeds the generation and the turn state
      if (deps.turnState() === 'idle') return; // already stopped
      await interrupt(fresh);
    }
  }

  async function stop(): Promise<StopOutcome> {
    const state = deps.turnState();
    if (state !== 'waiting' && state !== 'streaming') return { ok: true };
    // F8: check connectivity BEFORE dispatching stop.sent — an id-less stop must never move the
    // turn into 'stopping' (there would be nothing to time out, and Stop would look stuck).
    const sid = deps.liveSessionId();
    if (!sid) return { ok: false, message: 'Not connected.' };
    deps.dispatch({ type: 'stop.sent' });
    try {
      // A message that has not started has no turn to interrupt: cancel its admission (the
      // gateway interrupts it if it started meanwhile). No `hold_queue`: we cannot release one.
      const queued = state === 'waiting' ? await deps.submitter.queuedAdmission() : null;
      if (queued) {
        await onLiveSession((id) => deps.call('prompt.cancel', { session_id: id, admission_id: queued }));
      } else {
        await interruptTurn(sid);
      }
      if (deps.turnState() === 'idle') return { ok: true };
    } catch (e) {
      deps.dispatch({ type: 'stop.failed' });
      return { ok: false, message: messageOf(e, 'Could not stop the response.') };
    }
    clearFallback();
    cancelFallback = deps.setTimer(() => {
      cancelFallback = null;
      if (deps.turnState() !== 'stopping') return;
      void (async () => {
        try {
          await deps.reconnect('stop-timeout');
        } catch {
          // F7: swallow — reconnect's own failure doesn't change what happens next; we still run
          // the stuck-'stopping' check below so this never leaves an unhandled rejection.
        } finally {
          // The reconnect re-seeds from session.resume. A keeps `stopping` while the server still
          // reports the turn running (A deviation 6), so re-enable Stop rather than leave it stuck.
          if (deps.turnState() === 'stopping') deps.dispatch({ type: 'stop.failed' });
        }
      })();
    }, STOP_FALLBACK_MS);
    return { ok: true };
  }

  /** `rejected`: the turn takes no steer, so the text should be queued as its own message. */
  async function sendSteer(text: string): Promise<'steered' | 'rejected'> {
    const send = (id: string) =>
      deps.call('session.steer', { session_id: id, execution_generation: deps.generation(id) ?? 0, text });
    let res: Awaited<ReturnType<typeof send>>;
    try {
      res = await onLiveSession(send);
    } catch (e) {
      if (!isStale(e)) throw e;
      const fresh = await deps.resumeStored();
      if (deps.turnState() === 'idle') return 'rejected'; // the turn is over
      res = await send(fresh);
    }
    return 'status' in res && res.status === 'rejected' ? 'rejected' : 'steered';
  }

  async function steer(text: string): Promise<SteerOutcome> {
    try {
      if ((await sendSteer(text)) === 'steered') return { kind: 'steered' };
    } catch (e) {
      return { kind: 'error', message: messageOf(e, 'Could not steer.') };
    }
    try {
      await submitQueued(text);
      return { kind: 'submitted' };
    } catch (e) {
      return { kind: 'error', message: messageOf(e, 'Could not send.') };
    }
  }

  return { stop, steer, dispose: clearFallback };
}
