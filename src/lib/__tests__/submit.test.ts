import { RpcError } from '@/api/gatewayClient';
import { createSubmitter, type SubmitDeps } from '../submit';

function harness(...replies: unknown[]) {
  const calls: { session_id: string; text: string; submission_id?: string }[] = [];
  const resumeStored = jest.fn(async () => 'live-2');
  const submit = createSubmitter({
    call: (async (_method: string, params: (typeof calls)[number]) => {
      calls.push(params);
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next ?? { status: 'queued' };
    }) as unknown as SubmitDeps['call'],
    resumeStored,
  });
  return { submit, calls, resumeStored };
}

it('sends queued, clarify_batch and a fresh 128-bit submission id', async () => {
  const h = harness();
  expect(await h.submit('live-1', 'hi')).toEqual({ alreadyDone: false });
  await h.submit('live-1', 'hi');
  expect(h.calls[0]).toEqual({
    session_id: 'live-1', text: 'hi', queued: true, clarify_batch: true,
    submission_id: expect.stringMatching(/^[0-9a-f]{32}$/),
  });
  expect(h.calls[1].submission_id).not.toBe(h.calls[0].submission_id);
});

it('keeps the id on the retry after a resume', async () => {
  const h = harness(new RpcError('permission_denied', 4001, { reason: 'permission_denied', field: 'subscription' }));
  await h.submit('live-1', 'hi');
  expect(h.resumeStored).toHaveBeenCalledTimes(1);
  expect(h.calls.map((c) => c.session_id)).toEqual(['live-1', 'live-2']);
  expect(h.calls[1].submission_id).toBe(h.calls[0].submission_id);
});

it('keeps the id when the user resends after a send whose outcome is unknown', async () => {
  const h = harness(new RpcError('request timed out', -1), { status: 'terminal', outcome: 'completed' });
  await expect(h.submit('live-1', 'hi')).rejects.toThrow('request timed out');
  expect(await h.submit('live-1', 'hi')).toEqual({ alreadyDone: true });
  expect(h.calls[1].submission_id).toBe(h.calls[0].submission_id);
});

it('uses a new id after a refusal, or when the text changed', async () => {
  const h = harness(new RpcError('draining', 4001, { reason: 'runtime_draining' }), new RpcError('request timed out', -1));
  await expect(h.submit('live-1', 'hi')).rejects.toThrow();
  await expect(h.submit('live-1', 'hi')).rejects.toThrow();
  await h.submit('live-1', 'other');
  expect(new Set(h.calls.map((c) => c.submission_id)).size).toBe(3);
});
