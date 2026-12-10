import { createRequestRegistry } from '../request-registry';
import { createRequestRouter, shouldWarn, VAULT_DECLINED_MESSAGE } from '../request-router';
import { createTurnStore } from '../turn-store';
import type { RequestCardState } from '../turn-controller';
import type { ServerRequest } from '@/vendor/hermes-gateway';

function srq(id: string, method: string, params: Record<string, unknown> = {}, replayed = false) {
  const wire: unknown[] = [];
  const req: ServerRequest = {
    id, method, params, replayed,
    respond: (result) => {
      wire.push({ result });
    },
    fail: (code, message) => {
      wire.push({ error: { code, message } });
    },
  };
  return { req, wire };
}

function setup() {
  const store = createTurnStore();
  const registry = createRequestRegistry();
  const newCards: [string, boolean][] = [];
  let anchor: string | null = 'i7';
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const router = createRequestRouter({
    store, registry, anchorKey: () => anchor, now: () => 42,
    onNewCard: (c, replayed) => newCards.push([c.id, replayed]),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
  });
  return { store, registry, router, newCards, timers, setAnchor: (a: string | null) => (anchor = a) };
}

describe('request router', () => {
  it.each(['clarify', 'sudo', 'secret'])('accepts %s: card + registry, no wire answer', (method) => {
    const { store, registry, router } = setup();
    const { req, wire } = srq('srq-1', method, { session_id: 's' });
    expect(router.handleRequest(req)).toBe(true);
    expect(wire).toEqual([]);
    expect(store.getState().requests[0]).toMatchObject({ id: 'srq-1', method, receivedAt: 42, anchorKey: 'i7', status: 'pending' });
    expect(registry.respond('srq-1', { x: 1 })).toBe(true);
  });

  it('declines desktop-only methods (the channel then answers -32601) and makes no card', () => {
    const { store, router } = setup();
    // `approval` is an event at v1.0.0, never a server request.
    for (const m of ['approval', 'terminal.read', 'preview.read', 'preview.act', 'window.read', 'tour', 'display.install.sudo']) {
      expect(router.handleRequest(srq(`srq-${m}`, m).req)).toBe(false);
    }
    expect(store.getState().requests).toEqual([]);
  });

  it('vault: a declined card, an immediate -32601, and accepted (true)', () => {
    const { store, router } = setup();
    const { req, wire } = srq('srq-v', 'vault.code', { session_id: 's' });
    expect(router.handleRequest(req)).toBe(true);
    expect(wire).toEqual([{ error: { code: -32601, message: VAULT_DECLINED_MESSAGE } }]);
    expect(store.getState().requests[0]).toMatchObject({ kind: 'vault-declined', status: 'skipped' });
  });

  it('batch clarify replay answers seed lockedAnswers', () => {
    const { store, router } = setup();
    router.handleRequest(srq('srq-c', 'clarify', { session_id: 's', questions: [], answers: { q0: 'yes' } }, true).req);
    expect(store.getState().requests[0].lockedAnswers).toEqual({ q0: 'yes' });
  });

  it('onNewCard fires once per id with the replayed flag; a re-delivery is an update', () => {
    const { store, router, newCards } = setup();
    router.handleRequest(srq('srq-1', 'sudo').req);
    router.handleRequest(srq('srq-1', 'sudo', {}, true).req);
    expect(newCards).toEqual([['srq-1', false]]);
    expect(store.getState().requests).toHaveLength(1);
  });

  it('request.cancel → cancelled with reason; unknown reason → session_closed; consumed', () => {
    const { store, registry, router } = setup();
    router.handleRequest(srq('a', 'sudo').req);
    router.handleRequest(srq('b', 'clarify').req);
    expect(router.handleEvent({ type: 'request.cancel', payload: { id: 'a', method: 'sudo', reason: 'timeout' } })).toBe(true);
    router.handleEvent({ type: 'request.cancel', payload: { id: 'b', method: 'clarify', reason: 'weird' } });
    expect(store.getState().requests.map((r) => [r.id, r.status, r.cancelReason])).toEqual([
      ['a', 'cancelled', 'timeout'],
      ['b', 'cancelled', 'session_closed'],
    ]);
    expect(registry.respond('a', {})).toBe(false);
  });

  it('other events are not consumed', () => {
    const { router } = setup();
    expect(router.handleEvent({ type: 'message.delta', payload: { text: 'x' } })).toBe(false);
  });
});

const approvalPrompt = (over: Record<string, unknown> = {}) => ({
  kind: 'approval' as const, prompt_id: 'p1', execution_generation: 2, command: 'rm -rf a', description: 'delete', choices: ['once', 'deny'], timeout_s: 300, ...over,
});
const clarifyPrompt = { kind: 'clarify' as const, prompt_id: 'p2', execution_generation: 2, question: 'Colour?', choices: ['red'], multi_select: false };

describe('prompt events (v1.0.0 approvals and shared clarify)', () => {
  it('approval.request and clarify.request become prompt:<id> cards that keep the payload', () => {
    const { store, router, newCards } = setup();
    expect(router.handleEvent({ type: 'approval.request', payload: approvalPrompt() })).toBe(true);
    expect(router.handleEvent({ type: 'clarify.request', payload: clarifyPrompt })).toBe(true);
    expect(store.getState().requests).toEqual([
      expect.objectContaining({ id: 'prompt:p1', kind: 'approval', method: 'approval', status: 'pending', params: approvalPrompt(), anchorKey: 'i7' }),
      expect.objectContaining({ id: 'prompt:p2', kind: 'clarify', method: 'clarify', status: 'pending', params: clarifyPrompt }),
    ]);
    expect(newCards).toEqual([['prompt:p1', false], ['prompt:p2', false]]);
  });

  it('a payload without prompt_id or generation is consumed but makes no card', () => {
    const { store, router } = setup();
    expect(router.handleEvent({ type: 'approval.request', payload: approvalPrompt({ prompt_id: '' }) })).toBe(true);
    expect(router.handleEvent({ type: 'approval.request', payload: approvalPrompt({ execution_generation: undefined }) })).toBe(true);
    expect(router.handleEvent({ type: 'clarify.request', payload: null })).toBe(true);
    expect(store.getState().requests).toEqual([]);
  });

  it('a repeated event never re-opens a card (replay delivers answered prompts again)', () => {
    const { store, router, newCards } = setup();
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt() });
    store.dispatch({ type: 'request.answered', id: 'prompt:p1', resolution: 'once' });
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt(), replayed: true });
    expect(store.getState().requests.map((r) => r.status)).toEqual(['answered']);
    expect(newCards).toHaveLength(1);
  });

  it('receivePrompts (session.resume prompts[]) adds missing cards and re-arms listed ones, without a haptic', () => {
    const { store, router, newCards } = setup();
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt() });
    store.dispatch({ type: 'request.answering', id: 'prompt:p1' });
    router.receivePrompts([approvalPrompt(), clarifyPrompt]);
    expect(store.getState().requests.map((r) => [r.id, r.status])).toEqual([['prompt:p1', 'pending'], ['prompt:p2', 'pending']]);
    expect(newCards).toEqual([['prompt:p1', false], ['prompt:p2', true]]);
  });

  it.each(['approval.settled', 'clarify.settled'])('%s closes a pending card as no longer open', (type) => {
    const { store, router } = setup();
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt() });
    expect(router.handleEvent({ type, payload: { prompt_id: 'p1', execution_generation: 2 } })).toBe(true);
    expect(store.getState().requests[0]).toMatchObject({ status: 'cancelled', cancelReason: 'settled' });
  });

  // The gateway announces `<kind>.settled` for an expired prompt only when the turn ends.
  it('a prompt closes itself as timed out after its timeout_s', () => {
    const { store, router, timers } = setup();
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt({ timeout_s: 300 }) });
    router.receivePrompts([approvalPrompt({ timeout_s: 300 })]); // re-listing arms no second timer
    expect(timers.map((t) => t.ms)).toEqual([300_000]);
    timers[0].fn();
    expect(store.getState().requests[0]).toMatchObject({ status: 'cancelled', cancelReason: 'timeout' });
  });

  it('the deadline leaves an answered card alone, and dispose cancels it', () => {
    const { store, router, timers } = setup();
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt({ timeout_s: 300 }) });
    store.dispatch({ type: 'request.answered', id: 'prompt:p1', resolution: 'once' });
    timers[0].fn();
    expect(store.getState().requests[0].status).toBe('answered');
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt({ prompt_id: 'p9', timeout_s: 300 }) });
    router.dispose();
    expect(timers[1].cancelled).toBe(true);
  });

  it('a prompt without a usable timeout_s arms no timer', () => {
    const { router, timers } = setup();
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt({ timeout_s: undefined }) });
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt({ prompt_id: 'p3', timeout_s: 31_536_000 }) });
    expect(timers).toEqual([]);
  });

  it('a replayed prompt from before the resume that did not list it makes no card', () => {
    const { store, router } = setup();
    router.receivePrompts([], 50);
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt(), replayed: true, seq: 50 });
    expect(store.getState().requests).toEqual([]);
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt(), replayed: true, seq: 51 });
    expect(store.getState().requests).toHaveLength(1);
  });

  it('settled leaves a card we are answering to the RPC result', () => {
    const { store, router } = setup();
    router.handleEvent({ type: 'approval.request', payload: approvalPrompt() });
    store.dispatch({ type: 'request.answering', id: 'prompt:p1' });
    router.handleEvent({ type: 'approval.settled', payload: { prompt_id: 'p1', execution_generation: 2 } });
    expect(store.getState().requests[0].status).toBe('answering');
  });
});

// P7 (controller ruling): the live-only Warning haptic gate. Live request cards warrant the
// Warning haptic; replayed deliveries and vault-declined cards (nothing to answer) never do.
describe('shouldWarn', () => {
  function card(overrides: Partial<RequestCardState> = {}): RequestCardState {
    return {
      id: 'srq-1',
      kind: 'approval',
      method: 'approval',
      params: {},
      status: 'pending',
      receivedAt: 42,
      anchorKey: null,
      ...overrides,
    };
  }

  it('live approval → true', () => {
    expect(shouldWarn(card({ kind: 'approval' }), false)).toBe(true);
  });

  it('replayed approval → false', () => {
    expect(shouldWarn(card({ kind: 'approval' }), true)).toBe(false);
  });

  it('live vault-declined → false', () => {
    expect(shouldWarn(card({ kind: 'vault-declined', status: 'skipped' }), false)).toBe(false);
  });
});

// Review Focus 4 / Important finding: a throwing dependency (anchorKey, now, onNewCard) must
// never escape handleRequest/handleEvent — the vendored channel answers ANY onRequest handler
// throw with -32603, which withdraws an approval / blanks a clarify at 0.21.5.
describe('resilience against throwing deps', () => {
  it('a throwing anchorKey: handleRequest still returns true, card exists with anchorKey null, nothing on the wire', () => {
    const store = createTurnStore();
    const registry = createRequestRegistry();
    const router = createRequestRouter({
      store, registry,
      anchorKey: () => {
        throw new Error('boom');
      },
    });
    const { req, wire } = srq('srq-1', 'sudo');
    expect(router.handleRequest(req)).toBe(true);
    expect(wire).toEqual([]);
    expect(store.getState().requests[0]).toMatchObject({ id: 'srq-1', anchorKey: null });
  });

  it('a throwing anchorKey on the approval.request event: handleEvent still returns true, card exists with anchorKey null', () => {
    const store = createTurnStore();
    const registry = createRequestRegistry();
    const router = createRequestRouter({
      store, registry,
      anchorKey: () => {
        throw new Error('boom');
      },
    });
    expect(router.handleEvent({ type: 'approval.request', payload: approvalPrompt() })).toBe(true);
    expect(store.getState().requests[0]).toMatchObject({ id: 'prompt:p1', anchorKey: null });
  });

  it('a throwing onNewCard: handleRequest still returns true and the card exists', () => {
    const store = createTurnStore();
    const registry = createRequestRegistry();
    const router = createRequestRouter({
      store, registry, anchorKey: () => 'i7',
      onNewCard: () => {
        throw new Error('boom');
      },
    });
    const { req, wire } = srq('srq-1', 'sudo');
    expect(router.handleRequest(req)).toBe(true);
    expect(wire).toEqual([]);
    expect(store.getState().requests[0]).toMatchObject({ id: 'srq-1' });
  });
});
