import { createSessionState, newSessionParams } from '../session-state';

describe('session state record', () => {
  it('is seeded by a create/resume snapshot, per session', () => {
    const s = createSessionState();
    expect(s.get('a')).toBeUndefined();
    s.note('a', { execution_generation: 2, revision: 5 });
    s.note('b', { execution_generation: 1, revision: 0 });
    expect(s.get('a')).toEqual({ executionGeneration: 2, revision: 5 });
    expect(s.get('b')).toEqual({ executionGeneration: 1, revision: 0 });
  });

  it('only moves forward: a replayed or late frame never lowers either number', () => {
    const s = createSessionState();
    s.note('a', { execution_generation: 3, revision: 7 });
    s.note('a', { execution_generation: 2, revision: 6 });
    s.note('a', { execution_generation: null, revision: undefined });
    expect(s.get('a')).toEqual({ executionGeneration: 3, revision: 7 });
  });

  it('reads the generation stamped on every event frame', () => {
    const s = createSessionState();
    s.noteEvent({ type: 'message.start', session_id: 'a', execution_generation: 4, payload: {} } as never);
    expect(s.get('a')?.executionGeneration).toBe(4);
  });

  it.each(['session.info', 'session.updated'])('reads revision and generation from a %s payload', (type) => {
    const s = createSessionState();
    s.noteEvent({ type, session_id: 'a', payload: { revision: 9, execution_generation: 6 } } as never);
    expect(s.get('a')).toEqual({ executionGeneration: 6, revision: 9 });
  });

  it('ignores a revision carried by any other event (todo.updated counts its own)', () => {
    const s = createSessionState();
    s.noteEvent({ type: 'todo.updated', session_id: 'a', execution_generation: 1, payload: { todos: [], revision: 99 } } as never);
    expect(s.get('a')).toEqual({ executionGeneration: 1, revision: 0 });
  });

  it('ignores session-less broadcasts (sessions.changed has session_id "")', () => {
    const s = createSessionState();
    s.noteEvent({ type: 'sessions.changed', session_id: '', execution_generation: 3 } as never);
    expect(s.get('')).toBeUndefined();
  });
});

describe('newSessionParams', () => {
  // `tui`, never `gui`: only `gui` routes the agent's cron results to the Inbox.
  it('declares the source explicitly', () => {
    expect(newSessionParams(null)).toEqual({ source: 'tui' });
    expect(newSessionParams('work')).toEqual({ source: 'tui', profile: 'work' });
  });
});
