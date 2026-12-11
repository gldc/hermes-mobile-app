// src/lib/request-router.ts — routes server→client requests, session prompts and request-related
// events into the turn store (contract §4 routing rule, spec §6.0/§6.3). Registered at client
// construction, before the first connect(): a -32601 for a supported method is destructive
// (clarify blanked — review M3).
//
// Two kinds of card:
// - server requests (clarify batch, sudo, secret, vault): answered with a response frame;
//   re-delivered by `session.resume.open_requests`; closed by `request.cancel`.
// - session prompts (approval, shared clarify): `<kind>.request` events, answered by RPC;
//   re-delivered by `session.resume.prompts`; closed by `<kind>.settled`.
import type { CanonicalPendingPrompt, GatewayEvent, ServerRequest } from '@/vendor/hermes-gateway';
import type { RequestRegistry } from './request-registry';
import { kindForMethod, promptCardId, toCancelReason, type RequestCardState } from './turn-controller';
import type { TurnStore } from './turn-store';

export const VAULT_DECLINED_MESSAGE = 'not supported on mobile';

export interface RequestRouterDeps {
  store: TurnStore;
  registry: RequestRegistry;
  /** Key of the last transcript item right now (the card's anchor), or null. */
  anchorKey: () => string | null;
  now?: () => number;
  /** setTimeout wrapper returning a canceller (injected for tests). */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** A card appeared that was not already present (for haptics / closing the stream segment). */
  onNewCard?: (card: RequestCardState, replayed: boolean) => void;
}

export interface RequestRouter {
  /** The ServerRequestHandler: true = accepted, false = decline (the channel then answers
   * -32601). The vault branch answers its own -32601 via `req.fail` before returning true. */
  handleRequest(req: ServerRequest): boolean;
  /** Consumes request.cancel and the prompt events. true = consumed. */
  handleEvent(e: GatewayEvent | { type: string; payload?: unknown; replayed?: boolean; seq?: number }): boolean;
  /** The prompts a `session.resume` result lists as open, and its `last_sequence`. */
  receivePrompts(prompts: readonly CanonicalPendingPrompt[], lastSequence?: number): void;
  /** Cancels the pending prompt deadlines. */
  dispose(): void;
}

/** A longer prompt timeout than a day is "no deadline" (and would overflow setTimeout). */
const MAX_DEADLINE_MS = 86_400_000;

/** Never let a dependency call escape: the vendored channel answers ANY onRequest handler
 * throw with -32603, which blanks a clarify (review M3 / Review Focus 4). `fallback` is a thunk so it's only evaluated when `fn` actually throws. */
function safely<T>(fn: () => T, fallback: () => T): T {
  try {
    return fn();
  } catch {
    return fallback();
  }
}

export function createRequestRouter(deps: RequestRouterDeps): RequestRouter {
  const now = deps.now ?? Date.now;
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const deadlines = new Map<string, () => void>();
  // Up to here, the last resume's `prompts` is the whole truth about what is open.
  let listedThrough = 0;

  /** The gateway says `<kind>.settled` for an expired prompt only when the turn ends, so the card
   * closes itself. We receive a prompt after the gateway opened it, so this is never early. */
  function armDeadline(id: string, timeoutS: unknown): void {
    if (deadlines.has(id) || typeof timeoutS !== 'number' || !(timeoutS > 0) || timeoutS * 1000 > MAX_DEADLINE_MS) return;
    deadlines.set(
      id,
      setTimer(() => {
        const card = deps.store.getState().requests.find((r) => r.id === id);
        if (card?.status === 'pending') deps.store.dispatch({ type: 'request.cancelled', id, reason: 'timeout' });
      }, timeoutS * 1000),
    );
  }

  function receive(card: Omit<RequestCardState, 'status'>, replayed: boolean): void {
    const existed = deps.store.getState().requests.some((r) => r.id === card.id);
    deps.store.dispatch({ type: 'request.received', card });
    if (!existed) {
      const created = deps.store.getState().requests.find((r) => r.id === card.id);
      try {
        if (created) deps.onNewCard?.(created, replayed);
      } catch {
        // A UI callback must never escape: the channel would answer -32603, which blanks a
        // clarify (review M3).
      }
    }
  }

  /** `listed`: the gateway just reported it open (resume), so an existing card is re-armed. An
   * event never re-opens a card: a replay delivers prompts we have already answered. */
  function receivePrompt(kind: 'approval' | 'clarify', payload: unknown, replayed: boolean, listed: boolean): void {
    const p = (payload ?? {}) as { prompt_id?: unknown; execution_generation?: unknown; timeout_s?: unknown };
    if (typeof p.prompt_id !== 'string' || !p.prompt_id || typeof p.execution_generation !== 'number') return;
    const id = promptCardId(p.prompt_id);
    if (!listed && deps.store.getState().requests.some((r) => r.id === id)) return;
    receive(
      {
        id,
        kind,
        method: kind,
        params: payload,
        receivedAt: safely(now, Date.now),
        anchorKey: safely(deps.anchorKey, () => null),
      },
      replayed,
    );
    armDeadline(id, p.timeout_s);
  }

  return {
    dispose() {
      deadlines.forEach((cancel) => cancel());
      deadlines.clear();
    },
    receivePrompts(prompts, lastSequence) {
      if (typeof lastSequence === 'number') listedThrough = lastSequence;
      for (const p of prompts) {
        if (p?.kind === 'approval' || p?.kind === 'clarify') receivePrompt(p.kind, p, true, true);
      }
    },
    handleRequest(req) {
      const kind = kindForMethod(req.method);
      if (kind === null) return false; // desktop-only: channel answers -32601
      receive(
        {
          id: req.id,
          kind,
          method: req.method,
          params: req.params,
          receivedAt: safely(now, Date.now),
          anchorKey: safely(deps.anchorKey, () => null),
        },
        req.replayed === true,
      );
      if (kind === 'vault-declined') {
        req.fail(-32601, VAULT_DECLINED_MESSAGE); // first response wins → unanswered for all (spec §6.3)
        deps.store.dispatch({ type: 'request.answered', id: req.id, skipped: true });
        return true;
      }
      deps.registry.put(req);
      return true;
    },
    handleEvent(e) {
      if (e.type === 'request.cancel') {
        const p = (e.payload ?? {}) as { id?: unknown; reason?: unknown };
        if (typeof p.id === 'string') {
          deps.store.dispatch({ type: 'request.cancelled', id: p.id, reason: toCancelReason(p.reason) });
          deps.registry.drop(p.id);
        }
        return true;
      }
      if (e.type === 'approval.request' || e.type === 'clarify.request') {
        const seq = 'seq' in e ? e.seq : undefined;
        if (e.replayed === true && typeof seq === 'number' && seq <= listedThrough) return true;
        receivePrompt(e.type === 'approval.request' ? 'approval' : 'clarify', e.payload, e.replayed === true, false);
        return true;
      }
      if (e.type === 'approval.settled' || e.type === 'clarify.settled') {
        const p = (e.payload ?? {}) as { prompt_id?: unknown };
        if (typeof p.prompt_id === 'string') deps.store.dispatch({ type: 'request.settled', id: promptCardId(p.prompt_id) });
        return true;
      }
      return false;
    },
  };
}

/**
 * Live request cards warrant the Warning haptic; replayed deliveries and vault-declined
 * cards — nothing to answer — never do (contract §7 R4 / §8). Pure: fires no haptic itself
 * (no RN imports here) — the screen's `onNewCard` calls this and fires the haptic on true.
 */
export function shouldWarn(card: RequestCardState, replayed: boolean): boolean {
  return !replayed && card.kind !== 'vault-declined';
}
