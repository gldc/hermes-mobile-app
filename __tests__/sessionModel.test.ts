import { RpcError } from '../src/api/gatewayClient';
import { switchSessionModel } from '../src/api/sessionModel';
import { createSessionState } from '../src/lib/session-state';

const refused = (reason: string, data: Record<string, unknown> = {}) => new RpcError(reason, 4001, { reason, ...data });
const applied = { session_id: 's1', operation: 'model', revision: 3, execution_generation: 3, model: 'glm-5.2', provider: 'openrouter' };

function harness(...replies: unknown[]) {
  const calls: { method: string; params: any }[] = [];
  const session = createSessionState();
  session.note('s1', { revision: 2, execution_generation: 2 });
  session.note('s2', { revision: 8, execution_generation: 9 });
  const resumeSession = jest.fn(async () => 's2');
  const run = (over: { confirm?: string } = {}) =>
    switchSessionModel(
      (async (method: string, params: unknown) => {
        calls.push({ method, params });
        const next = replies.shift();
        if (next instanceof Error) throw next;
        return next;
      }) as any,
      { sessionId: 's1', provider: 'openrouter', model: 'glm-5.2', session, resumeSession, ...over },
    );
  return { run, calls, session, resumeSession };
}

describe('switchSessionModel (session.mutate)', () => {
  it("sends the model operation fenced on the session's revision and generation, and records the new ones", async () => {
    const h = harness(applied);
    expect(await h.run()).toEqual({ kind: 'ok', model: 'glm-5.2' });
    expect(h.calls).toEqual([
      {
        method: 'session.mutate',
        params: {
          session_id: 's1',
          request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
          expected_revision: 2,
          expected_generation: 2,
          operation: 'model',
          payload: { model: 'glm-5.2', provider: 'openrouter' },
        },
      },
    ]);
    expect(h.session.get('s1')).toEqual({ revision: 3, executionGeneration: 3 });
  });

  it('confirmation_required → confirm, carrying the token; resending includes it under a new request id', async () => {
    const h = harness(
      { status: 'confirmation_required', confirm_required: true, confirm: 'tok', confirm_message: 'Pricey!', warnings: [] },
      applied,
    );
    expect(await h.run()).toEqual({ kind: 'confirm', message: 'Pricey!', token: 'tok' });
    await h.run({ confirm: 'tok' });
    expect(h.calls[1].params.payload).toEqual({ model: 'glm-5.2', provider: 'openrouter', confirm: 'tok' });
    expect(h.calls[1].params.request_id).not.toBe(h.calls[0].params.request_id);
  });

  it('a confirmation without a message gets a default one', async () => {
    const h = harness({ status: 'confirmation_required', confirm: 'tok' });
    expect(await h.run()).toEqual({ kind: 'confirm', message: 'This model may be costly. Switch anyway?', token: 'tok' });
  });

  it('deferred (a turn is running) → deferred', async () => {
    const h = harness({ status: 'deferred', model: 'glm-5.2', revision: 2, execution_generation: 2 });
    expect(await h.run()).toEqual({ kind: 'deferred' });
  });

  it("revision_conflict → retries once with the refusal's fresh values and a new request id", async () => {
    const h = harness(refused('revision_conflict', { revision: 5, execution_generation: 4 }), applied);
    expect((await h.run()).kind).toBe('ok');
    expect(h.calls[1].params).toMatchObject({ expected_revision: 5, expected_generation: 4 });
    expect(h.calls[1].params.request_id).not.toBe(h.calls[0].params.request_id);
    expect(h.resumeSession).not.toHaveBeenCalled();
  });

  it('stale_generation → resumes and retries once on the fresh session', async () => {
    const h = harness(refused('stale_generation'), applied);
    expect((await h.run()).kind).toBe('ok');
    expect(h.calls[1].params).toMatchObject({ session_id: 's2', expected_revision: 8, expected_generation: 9 });
  });

  it('not subscribed → resumes and retries once', async () => {
    const h = harness(refused('permission_denied', { field: 'subscription' }), applied);
    expect((await h.run()).kind).toBe('ok');
    expect(h.calls.map((c) => c.params.session_id)).toEqual(['s1', 's2']);
  });

  it('a second conflict is an error', async () => {
    const h = harness(refused('revision_conflict', { revision: 5 }), refused('revision_conflict', { revision: 6 }));
    expect(await h.run()).toEqual({ kind: 'error', message: 'This chat changed while switching. Try again.' });
    expect(h.calls).toHaveLength(2);
  });

  it('model_resolution_failed reads as a sentence', async () => {
    const h = harness(refused('model_resolution_failed'));
    expect(await h.run()).toEqual({ kind: 'error', message: "The gateway couldn't set up that model." });
  });

  it('other failures surface their message', async () => {
    const h = harness(new RpcError('socket closed', -1));
    expect(await h.run()).toEqual({ kind: 'error', message: 'socket closed' });
  });
});
