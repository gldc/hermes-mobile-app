import { RpcError } from '../src/api/gatewayClient';
import {
  clarifySkipAllResult,
  createRequestResponder,
  valueResult,
  type ResponderDeps,
} from '../src/lib/request-answers';
import { initialTurnModel, reduceTurn, type RequestCardState, type TurnAction, type TurnModel } from '../src/lib/turn-controller';

const base = (over: Partial<RequestCardState>): RequestCardState => ({
  id: 'srq-1', kind: 'approval', method: 'approval', params: {}, status: 'pending',
  receivedAt: 0, anchorKey: null, ...over,
});

/** The responder guards on the STORE's card, as the screen wires it (final review m1): cards are put in
 * the store with `card()` / `clarify()`, and every dispatched action is reduced into it. */
function harness(respondOk = true, stillHeld = false) {
  let model: TurnModel = initialTurnModel();
  const put = (c: RequestCardState) => {
    model = { ...model, requests: [...model.requests.filter((r) => r.id !== c.id), c] };
    return c;
  };
  const actions: TurnAction[] = [];
  const calls: { method: string; params: unknown }[] = [];
  const replies: Record<string, unknown[]> = {};
  const respond = jest.fn((_id: string, _r: Record<string, unknown>) => respondOk);
  const drop = jest.fn();
  let live: string | null = 'live-1';
  const deps: ResponderDeps = {
    registry: { respond, drop, has: () => stillHeld },
    call: (async (method: string, params: unknown) => {
      calls.push({ method, params });
      const next = replies[method]?.shift();
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as ResponderDeps['call'],
    dispatch: (a) => {
      actions.push(a);
      model = reduceTurn(model, a);
    },
    liveSessionId: () => live,
    current: (id) => model.requests.find((r) => r.id === id),
  };
  return {
    r: createRequestResponder(deps),
    actions,
    calls,
    respond,
    drop,
    disconnect: () => (live = null),
    reply: (m: string, ...v: unknown[]) => (replies[m] = v),
    /** Put a card in the store (as the router does) and return it — the object a render holds. */
    card: (over: Partial<RequestCardState> = {}) => put(base(over)),
    clarify: (over: Partial<RequestCardState> = {}) => put(base({ kind: 'clarify', method: 'clarify', ...over })),
    /** An approval prompt card, as the router builds it from `approval.request`. */
    approval: (promptId = 'p1') =>
      put(base({ id: `prompt:${promptId}`, params: { kind: 'approval', prompt_id: promptId, execution_generation: 3, command: 'rm' } })),
    /** A shared-clarify prompt card (`clarify.request`). */
    shared: (promptId = 'c1') =>
      put(base({ id: `prompt:${promptId}`, kind: 'clarify', method: 'clarify', params: { kind: 'clarify', prompt_id: promptId, execution_generation: 3, question: 'q?' } })),
    status: (id = 'srq-1') => model.requests.find((r) => r.id === id)?.status,
  };
}

const refused = (reason: string) => new RpcError(reason, 4001, { reason });

test('result builders match the wire contract exactly', () => {
  expect(clarifySkipAllResult()).toEqual({});
  expect('answers' in clarifySkipAllResult()).toBe(false);
  expect(valueResult('v')).toEqual({ value: 'v' });
});

describe('approve (approval.respond)', () => {
  it("sends exactly the four keys with the card's generation; resolved → answered", async () => {
    const h = harness();
    h.reply('approval.respond', { status: 'resolved', prompt_id: 'p1' });
    expect(await h.r.approve(h.approval(), 'once')).toEqual({ ok: true });
    expect(h.calls).toEqual([
      { method: 'approval.respond', params: { session_id: 'live-1', execution_generation: 3, prompt_id: 'p1', choice: 'once' } },
    ]);
    expect(h.actions).toEqual([
      { type: 'request.answering', id: 'prompt:p1' },
      { type: 'request.answered', id: 'prompt:p1', resolution: 'once' },
    ]);
    expect(h.respond).not.toHaveBeenCalled();
  });
  it.each([
    ['already_resolved', { status: 'already_resolved', prompt_id: 'p1' }],
    ['stale_generation', refused('stale_generation')],
  ])('%s → the card closes as no longer open', async (_name, reply) => {
    const h = harness();
    h.reply('approval.respond', reply);
    expect(await h.r.approve(h.approval(), 'once')).toEqual({ ok: true });
    expect(h.actions.at(-1)).toEqual({ type: 'request.cancelled', id: 'prompt:p1', reason: 'settled' });
  });
  it('any other failure re-arms the card with the message', async () => {
    const h = harness();
    h.reply('approval.respond', new RpcError('socket closed', -1));
    expect(await h.r.approve(h.approval(), 'once')).toEqual({ ok: false, message: 'socket closed' });
    expect(h.actions.at(-1)).toEqual({ type: 'request.failed', id: 'prompt:p1' });
  });
  it('no live session → nothing sent, card open', async () => {
    const h = harness();
    h.disconnect();
    expect(await h.r.approve(h.approval(), 'once')).toEqual({ ok: false, message: 'Not connected.' });
    expect(h.calls).toHaveLength(0);
    expect(h.status('prompt:p1')).toBe('pending');
  });
  it('an answer that reached no socket keeps a server-request card open', () => {
    const h = harness(false, true);
    expect(h.r.value(h.card({ kind: 'secure-entry', method: 'secret' }), 'v')).toEqual({ ok: false, message: 'Not connected.' });
    expect(h.actions).toEqual([]);
    expect(h.status()).toBe('pending');
  });
  it('an unknown server request id → card closed, error outcome', () => {
    const h = harness(false);
    expect(h.r.value(h.card({ kind: 'secure-entry', method: 'sudo' }), 'v')).toEqual({ ok: false, message: 'This request is no longer open.' });
    expect(h.actions).toEqual([{ type: 'request.cancelled', id: 'srq-1', reason: 'session_closed' }]);
  });
  it('a settled card is not answered twice (double tap)', async () => {
    const h = harness();
    await h.r.approve(h.card({ id: 'prompt:p1', status: 'answered' }), 'once');
    expect(h.calls).toHaveLength(0);
  });
});

describe('clarify', () => {
  const one = (qid: string) => ({ questions: [{ qid, question: 'Which?' }] });
  it('a one-question batch answers its server request with {answers:{qid}}; "" skips; multi-select is a JSON array string', async () => {
    const h = harness();
    await h.r.clarifySingle(h.clarify({ params: one('q0') }), 'Blue');
    await h.r.clarifySingle(h.clarify({ id: 'srq-2', params: one('q0') }), '');
    await h.r.clarifySingle(h.clarify({ id: 'srq-3', params: one('q7') }), ['A', 'C']);
    expect(h.respond.mock.calls).toEqual([
      ['srq-1', { answers: { q0: 'Blue' } }],
      ['srq-2', { answers: { q0: '' } }],
      ['srq-3', { answers: { q7: '["A","C"]' } }],
    ]);
    expect(h.calls).toHaveLength(0);
    expect(h.actions).toEqual([
      { type: 'request.answered', id: 'srq-1', skipped: false, resolution: 'Blue' },
      { type: 'request.answered', id: 'srq-2', skipped: true, resolution: '' },
      { type: 'request.answered', id: 'srq-3', skipped: false, resolution: 'A, C' },
    ]);
  });
  it('a shared clarify answers with clarify.respond', async () => {
    const h = harness();
    h.reply('clarify.respond', { status: 'resolved', prompt_id: 'c1' }, { status: 'resolved', prompt_id: 'c2' });
    expect(await h.r.clarifySingle(h.shared(), ['A', 'C'])).toEqual({ ok: true });
    expect(await h.r.clarifySkipAll(h.shared('c2'))).toEqual({ ok: true });
    expect(h.calls).toEqual([
      { method: 'clarify.respond', params: { session_id: 'live-1', execution_generation: 3, prompt_id: 'c1', answer: '["A","C"]' } },
      { method: 'clarify.respond', params: { session_id: 'live-1', execution_generation: 3, prompt_id: 'c2', answer: '' } },
    ]);
    expect(h.actions).toContainEqual({ type: 'request.answered', id: 'prompt:c1', skipped: false, resolution: 'A, C' });
    expect(h.actions).toContainEqual({ type: 'request.answered', id: 'prompt:c2', skipped: true, resolution: '' });
    expect(h.respond).not.toHaveBeenCalled();
  });
  it('a shared clarify that already ended closes as no longer open', async () => {
    const h = harness();
    h.reply('clarify.respond', refused('stale_generation'));
    expect(await h.r.clarifySingle(h.shared(), 'x')).toEqual({ ok: true });
    expect(h.actions.at(-1)).toEqual({ type: 'request.cancelled', id: 'prompt:c1', reason: 'settled' });
  });
  it('lock: ok with remaining → locked; remaining [] → locked + answered (no response frame); resolving drops the registry entry (Preflight F11)', async () => {
    const h = harness();
    h.reply('clarify.lock', { status: 'ok', remaining: ['q1'] }, { status: 'ok', remaining: [] });
    expect(await h.r.clarifyLock(h.clarify(), 'q0', ['a', 'b'])).toBe('ok');
    expect(h.drop).not.toHaveBeenCalled();
    expect(await h.r.clarifyLock(h.clarify(), 'q1', '')).toBe('resolved');
    expect(h.calls).toEqual([
      { method: 'clarify.lock', params: { request_id: 'srq-1', question_id: 'q0', answer: ['a', 'b'] } },
      { method: 'clarify.lock', params: { request_id: 'srq-1', question_id: 'q1', answer: '' } },
    ]);
    expect(h.actions).toEqual([
      { type: 'request.locked', id: 'srq-1', qid: 'q0', answer: ['a', 'b'] },
      { type: 'request.locked', id: 'srq-1', qid: 'q1', answer: '' },
      { type: 'request.answered', id: 'srq-1' },
    ]);
    expect(h.respond).not.toHaveBeenCalled();
    expect(h.drop).toHaveBeenCalledTimes(1);
    expect(h.drop).toHaveBeenCalledWith('srq-1');
  });
  it('lock: expired → Timed out', async () => {
    const h = harness();
    h.reply('clarify.lock', { status: 'expired' });
    expect(await h.r.clarifyLock(h.clarify(), 'q0', 'x')).toBe('expired');
    expect(h.actions).toEqual([{ type: 'request.cancelled', id: 'srq-1', reason: 'timeout' }]);
    expect(h.drop).not.toHaveBeenCalled();
  });
  it('lock: RPC failure → failed, no state change', async () => {
    const h = harness();
    h.reply('clarify.lock', new RpcError('bad qid', 4002));
    expect(await h.r.clarifyLock(h.clarify(), 'q9', 'x')).toBe('failed');
    expect(h.actions).toEqual([]);
    expect(h.drop).not.toHaveBeenCalled();
  });
  it('lock on a non-pending card does nothing', async () => {
    const h = harness();
    expect(await h.r.clarifyLock(h.clarify({ status: 'answering' }), 'q0', 'x')).toBe('failed');
    expect(h.calls).toHaveLength(0);
  });
  it('submitAll locks the given questions in order and resolves', async () => {
    const h = harness();
    h.reply('clarify.lock', { status: 'ok', remaining: ['q2'] }, { status: 'ok', remaining: [] });
    expect(await h.r.clarifySubmitAll(h.clarify(), [{ qid: 'q1', answer: 'x' }, { qid: 'q2', answer: '' }])).toBe('resolved');
    expect(h.calls.map((c) => (c.params as { question_id: string }).question_id)).toEqual(['q1', 'q2']);
    expect(h.actions[0]).toEqual({ type: 'request.answering', id: 'srq-1' });
    expect(h.drop).toHaveBeenCalledWith('srq-1');
  });
  it('submitAll stops at expired (Review Focus 4)', async () => {
    const h = harness();
    h.reply('clarify.lock', { status: 'ok', remaining: ['q2'] }, { status: 'expired' });
    expect(await h.r.clarifySubmitAll(h.clarify(), [{ qid: 'q1', answer: 'x' }, { qid: 'q2', answer: 'y' }, { qid: 'q3', answer: 'z' }])).toBe('expired');
    expect(h.calls).toHaveLength(2);
    expect(h.actions.at(-1)).toEqual({ type: 'request.cancelled', id: 'srq-1', reason: 'timeout' });
  });
  it('submitAll failure mid-way keeps earlier locks and re-arms the card (Review Focus 4)', async () => {
    const h = harness();
    h.reply('clarify.lock', { status: 'ok', remaining: ['q2'] }, new RpcError('socket closed', -1));
    expect(await h.r.clarifySubmitAll(h.clarify(), [{ qid: 'q1', answer: 'x' }, { qid: 'q2', answer: 'y' }])).toBe('failed');
    expect(h.actions).toEqual([
      { type: 'request.answering', id: 'srq-1' },
      { type: 'request.locked', id: 'srq-1', qid: 'q1', answer: 'x' },
      { type: 'request.failed', id: 'srq-1' },
    ]);
  });
  it('submitAll: every lock returns ok but the gateway still lists open question ids → request.failed + \'ok\' (Preflight F11)', async () => {
    const h = harness();
    h.reply('clarify.lock', { status: 'ok', remaining: ['q2'] }, { status: 'ok', remaining: ['q99'] });
    expect(await h.r.clarifySubmitAll(h.clarify(), [{ qid: 'q1', answer: 'x' }, { qid: 'q2', answer: 'y' }])).toBe('ok');
    expect(h.actions).toEqual([
      { type: 'request.answering', id: 'srq-1' },
      { type: 'request.locked', id: 'srq-1', qid: 'q1', answer: 'x' },
      { type: 'request.locked', id: 'srq-1', qid: 'q2', answer: 'y' },
      { type: 'request.failed', id: 'srq-1' },
    ]);
    expect(h.drop).not.toHaveBeenCalled();
  });
  it('skipAll responds with no answers (cancel-all)', async () => {
    const h = harness();
    expect(await h.r.clarifySkipAll(h.clarify())).toEqual({ ok: true });
    expect(h.respond).toHaveBeenCalledWith('srq-1', {});
    expect(h.actions).toEqual([{ type: 'request.answered', id: 'srq-1', skipped: true }]);
  });
});

describe('value (sudo/secret)', () => {
  const SECRET = 'sk-live-DO-NOT-LEAK-4242';
  it('responds {value} and dispatches nothing that contains the value', () => {
    const h = harness();
    expect(h.r.value(h.card({ kind: 'secure-entry', method: 'secret' }), SECRET)).toEqual({ ok: true });
    expect(h.respond).toHaveBeenCalledWith('srq-1', { value: SECRET });
    expect(h.actions).toEqual([{ type: 'request.answered', id: 'srq-1', skipped: false }]);
    expect(JSON.stringify(h.actions)).not.toContain(SECRET);
  });
  it('"" is Skip', () => {
    const h = harness();
    h.r.value(h.card({ kind: 'secure-entry', method: 'sudo' }), '');
    expect(h.respond).toHaveBeenCalledWith('srq-1', { value: '' });
    expect(h.actions).toEqual([{ type: 'request.answered', id: 'srq-1', skipped: true }]);
  });
});

// Final review m1: a second press whose handler still holds the card from an older render (still
// `pending`) must not send a second answer.
describe('answers guard on the store, not the rendered card (m1)', () => {
  it('approve: two synchronous taps send one approval.respond', async () => {
    const h = harness();
    h.reply('approval.respond', { status: 'resolved', prompt_id: 'p1' });
    const rendered = h.approval();
    await Promise.all([h.r.approve(rendered, 'once'), h.r.approve(rendered, 'once')]);
    expect(h.calls).toHaveLength(1);
    expect(h.status('prompt:p1')).toBe('answered');
  });
  it('clarify single, skip all and value: a second synchronous answer sends nothing', async () => {
    const h = harness();
    const single = h.clarify({ id: 'c1', params: { questions: [{ qid: 'q0', question: '?' }] } });
    void h.r.clarifySingle(single, 'Blue');
    void h.r.clarifySingle(single, 'Red');
    const batch = h.clarify({ id: 'c2' });
    void h.r.clarifySkipAll(batch);
    void h.r.clarifySkipAll(batch);
    const secret = h.card({ id: 's1', kind: 'secure-entry', method: 'secret' });
    h.r.value(secret, 'v');
    h.r.value(secret, 'v');
    expect(h.respond.mock.calls.map((c) => c[0])).toEqual(['c1', 'c2', 's1']);
  });
  it('a lock tapped while Submit all is in flight is not sent', async () => {
    const h = harness();
    h.reply('clarify.lock', { status: 'ok', remaining: [] });
    const rendered = h.clarify();
    const all = h.r.clarifySubmitAll(rendered, [{ qid: 'q0', answer: 'x' }]);
    expect(await h.r.clarifyLock(rendered, 'q0', 'y')).toBe('failed');
    expect(await all).toBe('resolved');
    expect(h.calls).toHaveLength(1);
  });
  it('a card the store no longer has is not answered', () => {
    const h = harness();
    expect(h.r.value(base({ kind: 'secure-entry', method: 'sudo' }), 'pw')).toEqual({ ok: true });
    expect(h.respond).not.toHaveBeenCalled();
  });
});
