import { RpcError } from '@/api/gatewayClient';
import { createSubmitter, UNCONFIRMED_TTL_MS, type SubmitDeps } from '../submit';

function harness(...replies: unknown[]) {
  const calls: { session_id: string; text: string; submission_id?: string }[] = [];
  const resumeStored = jest.fn(async () => 'live-2');
  const clock = { now: 1_000, connection: 1 };
  const submitter = createSubmitter({
    call: (async (_method: string, params: (typeof calls)[number]) => {
      calls.push(params);
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next ?? { status: 'queued', admission_id: `a${calls.length}` };
    }) as unknown as SubmitDeps['call'],
    resumeStored,
    now: () => clock.now,
    connection: () => clock.connection,
  });
  const attached: string[] = [];
  const photo = (key = 'AAAA') => ({
    key,
    attach: async (sid: string) => {
      attached.push(`${sid}:${key}`);
    },
  });
  return { submitter, submit: submitter.send, calls, resumeStored, clock, attached, photo };
}
const timedOut = () => new RpcError('request timed out', -1);
const refused = () => new RpcError('draining', 4001, { reason: 'runtime_draining' });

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

it('forgets an unconfirmed id after a while: a later "continue" is a new message', async () => {
  const h = harness(timedOut(), timedOut());
  await expect(h.submit('live-1', 'continue')).rejects.toThrow();
  h.clock.now += UNCONFIRMED_TTL_MS - 1;
  await expect(h.submit('live-1', 'continue')).rejects.toThrow();
  h.clock.now += UNCONFIRMED_TTL_MS;
  await h.submit('live-1', 'continue');
  expect(h.calls[1].submission_id).toBe(h.calls[0].submission_id);
  expect(h.calls[2].submission_id).not.toBe(h.calls[1].submission_id);
});

it.each([
  ['pending', (id: string) => ({ pending: [{ input_id: id }], messages: [] })],
  ['history', (id: string) => ({ pending: [], messages: [{ role: 'user', display_metadata: { submission_id: id } }] })],
])('forgets the id once a resume shows it was admitted (%s)', async (_where, resumed) => {
  const h = harness(timedOut());
  await expect(h.submit('live-1', 'continue')).rejects.toThrow();
  h.submitter.observe(resumed(h.calls[0].submission_id!) as never);
  await h.submit('live-1', 'continue');
  expect(h.calls[1].submission_id).not.toBe(h.calls[0].submission_id);
});

it('does not reuse the id in another session', async () => {
  const h = harness(timedOut());
  await expect(h.submit('live-1', 'hi')).rejects.toThrow();
  await h.submit('live-9', 'hi');
  expect(h.calls[1].submission_id).not.toBe(h.calls[0].submission_id);
});

describe('with a photo', () => {
  it('attaches before submitting, and a retry on the same socket does not attach again', async () => {
    const h = harness(timedOut());
    await expect(h.submit('live-1', 'look', h.photo())).rejects.toThrow();
    await h.submit('live-1', 'look', h.photo());
    expect(h.attached).toEqual(['live-1:AAAA']);
    expect(h.calls[1].submission_id).toBe(h.calls[0].submission_id);
  });

  it('attaches again on a new socket, which no longer holds it (same id)', async () => {
    const h = harness(timedOut());
    await expect(h.submit('live-1', 'look', h.photo())).rejects.toThrow();
    h.clock.connection = 2;
    await h.submit('live-1', 'look', h.photo());
    expect(h.attached).toHaveLength(2);
    expect(h.calls[1].submission_id).toBe(h.calls[0].submission_id);
  });

  it('a different photo with the same text is a different message', async () => {
    const h = harness(timedOut());
    await expect(h.submit('live-1', 'look', h.photo('AAAA'))).rejects.toThrow();
    await h.submit('live-1', 'look', h.photo('BBBB'));
    expect(h.attached).toEqual(['live-1:AAAA', 'live-1:BBBB']);
    expect(h.calls[1].submission_id).not.toBe(h.calls[0].submission_id);
  });

  it('a refused submit leaves the photo attached, so the next try does not add a second', async () => {
    const h = harness(refused());
    await expect(h.submit('live-1', 'look', h.photo())).rejects.toThrow();
    await h.submit('live-1', 'look', h.photo());
    expect(h.attached).toHaveLength(1);
  });

  it('attaches again for the next message, and after an unknown id has expired', async () => {
    const h = harness({ status: 'queued', admission_id: 'a' }, timedOut());
    await h.submit('live-1', 'look', h.photo());
    await expect(h.submit('live-1', 'look', h.photo())).rejects.toThrow();
    h.clock.now += UNCONFIRMED_TTL_MS;
    await h.submit('live-1', 'look', h.photo());
    expect(h.attached).toHaveLength(3);
  });
});

describe('queuedAdmission', () => {
  it('is the admission of the latest send, even asked while it is still in flight', async () => {
    const h = harness();
    const sending = h.submit('live-1', 'hi');
    const asked = h.submitter.queuedAdmission();
    await sending;
    expect(await asked).toBe('a1');
  });

  it('is null before any send, after a failed one, and for one that already ran', async () => {
    const h = harness(timedOut(), { status: 'terminal', admission_id: 'old' });
    expect(await h.submitter.queuedAdmission()).toBeNull();
    await expect(h.submit('live-1', 'hi')).rejects.toThrow();
    expect(await h.submitter.queuedAdmission()).toBeNull();
    await h.submit('live-1', 'hi');
    expect(await h.submitter.queuedAdmission()).toBeNull();
  });
});
