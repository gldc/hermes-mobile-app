// __tests__/sessionsApi.test.ts
import { CookieJar } from '../src/api/cookieJar';
import { AuthError, HttpError, RestClient } from '../src/api/restClient';
import { deleteSession, renameSession, setSessionArchived } from '../src/api/sessions';

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      json: async () => body,
    } as unknown as Response;
  };
  return Object.assign(fn, { calls });
}

describe('RestClient.patch', () => {
  it('sends a PATCH with a JSON body and cookies', async () => {
    const jar = new CookieJar();
    jar.ingest(['hermes_session_at=tok; Path=/']);
    const f = fakeFetch(200, { ok: true });
    const c = new RestClient('http://h', jar, f as any);
    await c.patch('/api/sessions/abc', { title: 'New' });
    expect(f.calls[0].url).toBe('http://h/api/sessions/abc');
    expect(f.calls[0].init.method).toBe('PATCH');
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ title: 'New' });
    expect((f.calls[0].init.headers as Record<string, string>)['Cookie']).toBe('hermes_session_at=tok');
  });
});

const SNAPSHOT = { session_id: 'abc', exists: true, runtime_revision: 4, runtime_generation: 2, project_id: null };
const HEX = expect.stringMatching(/^[0-9a-f]{32}$/);

/** A client whose mutation-snapshot GETs and mutations answer from queues. */
function fakeClient(...replies: unknown[]) {
  const calls: { verb: string; path: string; body?: any }[] = [];
  let revision = SNAPSHOT.runtime_revision;
  const mutate = async (verb: string, path: string, body?: unknown) => {
    calls.push({ verb, path, body });
    const next = replies.shift() ?? { ok: true };
    if (next instanceof Error) throw next;
    return next as any;
  };
  return {
    calls,
    client: {
      get: async (path: string) => {
        calls.push({ verb: 'GET', path });
        return { ...SNAPSHOT, runtime_revision: revision++ } as any;
      },
      patch: (path: string, body?: unknown) => mutate('PATCH', path, body),
      del: (path: string) => mutate('DELETE', path),
    },
  };
}

const query = (path: string) => Object.fromEntries(new URL(path, 'http://h').searchParams);

describe('renameSession', () => {
  it('reads the mutation snapshot, then PATCHes with a request id and the revision', async () => {
    const f = fakeClient({ ok: true, title: 'Renamed' });
    expect(await renameSession(f.client, 'abc', 'Renamed')).toEqual({ ok: true, title: 'Renamed' });
    expect(f.calls).toEqual([
      { verb: 'GET', path: '/api/sessions/abc/mutation-snapshot' },
      { verb: 'PATCH', path: '/api/sessions/abc', body: { title: 'Renamed', request_id: HEX, expected_revision: 4 } },
    ]);
  });

  it('sends an empty title to clear it, and the profile on both requests', async () => {
    const f = fakeClient();
    await renameSession(f.client, 'a/b c', '', 'work');
    expect(f.calls[0].path).toBe('/api/sessions/a%2Fb%20c/mutation-snapshot?profile=work');
    expect(f.calls[1]).toMatchObject({ path: '/api/sessions/a%2Fb%20c', body: { title: '', profile: 'work' } });
  });

  it.each(['revision_conflict', 'stale_generation'])('409 %s → new snapshot, new request id, one retry', async (detail) => {
    const f = fakeClient(new HttpError(409, detail), { ok: true, title: 'x' });
    await renameSession(f.client, 'abc', 'x');
    expect(f.calls.map((c) => c.verb)).toEqual(['GET', 'PATCH', 'GET', 'PATCH']);
    expect(f.calls[3].body.expected_revision).toBe(5);
    expect(f.calls[3].body.request_id).not.toBe(f.calls[1].body.request_id);
  });

  it('a second conflict is surfaced in words', async () => {
    const f = fakeClient(new HttpError(409, 'revision_conflict'), new HttpError(409, 'revision_conflict'));
    await expect(renameSession(f.client, 'abc', 'x')).rejects.toThrow('This chat changed meanwhile. Try again.');
    expect(f.calls).toHaveLength(4);
  });

  it.each([new TypeError('Network request failed'), new HttpError(0, 'request timed out after 20s')])(
    'unknown outcome (%s) → resends the identical request once, same request id',
    async (failure) => {
      const f = fakeClient(failure, { ok: true, title: 'x' });
      await renameSession(f.client, 'abc', 'x');
      expect(f.calls.map((c) => c.verb)).toEqual(['GET', 'PATCH', 'PATCH']);
      expect(f.calls[2].body).toEqual(f.calls[1].body);
    },
  );

  it.each([
    [new HttpError(409, 'session_busy'), 'This chat is busy. Try again when its reply has finished.'],
    [new HttpError(404, 'not_found'), 'This chat no longer exists.'],
    [new HttpError(400, 'Title already in use'), 'Title already in use'],
  ])('a definitive refusal is not retried', async (failure, message) => {
    const f = fakeClient(failure);
    await expect(renameSession(f.client, 'abc', 'x')).rejects.toMatchObject({ message, status: failure.status });
    expect(f.calls).toHaveLength(2);
  });

  it('passes an auth failure through for the re-login wrapper', async () => {
    const f = fakeClient(new AuthError('session expired'));
    await expect(renameSession(f.client, 'abc', 'x')).rejects.toBeInstanceOf(AuthError);
    expect(f.calls).toHaveLength(2);
  });
});

describe('setSessionArchived', () => {
  it('PATCHes archived true/false with the mutation identity and optional profile', async () => {
    const f = fakeClient();
    await setSessionArchived(f.client, 'abc', true);
    await setSessionArchived(f.client, 'abc', false, 'work');
    expect(f.calls[1].body).toEqual({ archived: true, request_id: HEX, expected_revision: 4 });
    expect(f.calls[3].body).toEqual({ archived: false, profile: 'work', request_id: HEX, expected_revision: 5 });
  });
});

describe('deleteSession', () => {
  it('DELETEs with the request id, revision and generation in the query', async () => {
    const f = fakeClient({ ok: true, deleted_ids: ['abc'] });
    expect(await deleteSession(f.client, 'abc', 'work')).toMatchObject({ ok: true });
    expect(f.calls[1].verb).toBe('DELETE');
    expect(f.calls[1].path.startsWith('/api/sessions/abc?')).toBe(true);
    expect(query(f.calls[1].path)).toEqual({ profile: 'work', request_id: HEX, expected_revision: '4', expected_generation: '2' });
  });

  it('a session the snapshot no longer has counts as deleted, and nothing is sent', async () => {
    const gone = { get: async () => ({ exists: false, runtime_revision: 0, runtime_generation: null }) as any };
    const del = jest.fn();
    expect(await deleteSession({ ...gone, del }, 'abc')).toEqual({ ok: true, already_absent: true });
    await expect(renameSession({ ...gone, patch: jest.fn() }, 'abc', 'x')).rejects.toMatchObject({
      status: 404,
      message: 'This chat no longer exists.',
    });
    expect(del).not.toHaveBeenCalled();
  });

  it('already absent counts as deleted', async () => {
    const f = fakeClient({ ok: true, already_absent: true });
    expect(await deleteSession(f.client, 'abc')).toEqual({ ok: true, already_absent: true });
  });
});
