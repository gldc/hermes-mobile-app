import { RpcError } from '@/api/gatewayClient';
import { withStaleSessionRetry } from '@/api/stale-session';

const refused = (reason: string, data: Record<string, unknown> = {}) => new RpcError(reason, 4001, { reason, ...data });

async function attempt(first: Error) {
  const seen: string[] = [];
  const resume = jest.fn(async () => 'fresh');
  const run = async (sid: string) => {
    seen.push(sid);
    if (seen.length === 1) throw first;
    return 'ok';
  };
  const out = await withStaleSessionRetry('stale', run, resume).catch((e: unknown) => e);
  return { out, seen, resumes: resume.mock.calls.length };
}

describe('withStaleSessionRetry', () => {
  it.each([
    ['not_found', refused('not_found')],
    ['permission_denied on the subscription', refused('permission_denied', { field: 'subscription' })],
  ])('%s → resume once and retry on the fresh id', async (_name, error) => {
    expect(await attempt(error)).toEqual({ out: 'ok', seen: ['stale', 'fresh'], resumes: 1 });
  });

  it.each([
    ['stale_generation', refused('stale_generation')],
    ['invalid_params', refused('invalid_params', { fields: ['text'] })],
    ['revision_conflict', refused('revision_conflict')],
    ['permission_denied on anything else', refused('permission_denied', { field: 'profile' })],
    ['permission_denied with no field', refused('permission_denied')],
    ['a bare 4001', new RpcError('session not found', 4001)],
    ['a socket error', new RpcError('socket closed', -1)],
  ])('%s → surfaced, never resent', async (_name, error) => {
    expect(await attempt(error)).toEqual({ out: error, seen: ['stale'], resumes: 0 });
  });

  it('a second refusal is surfaced, not retried again', async () => {
    const resume = jest.fn(async () => 'fresh');
    await expect(
      withStaleSessionRetry('stale', async () => Promise.reject(refused('not_found')), resume),
    ).rejects.toMatchObject({ reason: 'not_found' });
    expect(resume).toHaveBeenCalledTimes(1);
  });
});
