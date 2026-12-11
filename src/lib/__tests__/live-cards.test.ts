import type { ChatItem } from '@/components/message-row';
import { sealSubagentCards, withSubagentEvent, withTodo } from '../live-cards';

function keyer() {
  let i = 0;
  return () => `k${i++}`;
}

const ev = (type: string, subagent_id: string, extra: Record<string, unknown> = {}) => ({
  type,
  payload: { subagent_id, ...extra },
});

describe('withSubagentEvent', () => {
  it('opens one card and keeps parallel subagents on it', () => {
    const next = keyer();
    let items = withSubagentEvent([], ev('subagent.start', 'a'), 1, next);
    items = withSubagentEvent(items, ev('subagent.start', 'b'), 2, next);
    expect(items).toHaveLength(1);
    expect(items[0].subagent!.subagents.map((s) => s.key)).toEqual(['a', 'b']);
  });

  it('keeps updating its own card after later rows, and seals it when every subagent completed', () => {
    const next = keyer();
    let items = withSubagentEvent([], ev('subagent.start', 'a'), 1, next);
    items = [...items, { key: 'reply', role: 'assistant', text: 'Dispatched.' } as ChatItem];
    items = withSubagentEvent(items, ev('subagent.tool', 'a', { tool_name: 'terminal' }), 2, next);
    items = withSubagentEvent(items, ev('subagent.complete', 'a', { status: 'completed' }), 3, next);
    expect(items.map((i) => i.role)).toEqual(['subagent', 'assistant']);
    expect(items[0].subagent).toMatchObject({ finalized: true, subagents: [{ status: 'completed', activity: 'terminal' }] });
  });

  it('a new subagent after a finished batch opens a new card; the old id still finds the old one', () => {
    const next = keyer();
    let items = withSubagentEvent([], ev('subagent.start', 'a'), 1, next);
    items = withSubagentEvent(items, ev('subagent.complete', 'a', { status: 'completed' }), 2, next);
    items = withSubagentEvent(items, ev('subagent.start', 'b'), 3, next);
    items = withSubagentEvent(items, ev('subagent.progress', 'a'), 4, next);
    expect(items.map((i) => i.subagent!.subagents.map((s) => s.key))).toEqual([['a'], ['b']]);
  });

  it('a sealed card stops its running rows; a later event for one of them updates that card', () => {
    const next = keyer();
    let items = withSubagentEvent([], ev('subagent.start', 'a'), 1, next);
    items = sealSubagentCards(items);
    expect(items[0].subagent).toMatchObject({ finalized: true, subagents: [{ status: 'stopped' }] });
    items = withSubagentEvent(items, ev('subagent.complete', 'a', { status: 'completed' }), 2, next);
    expect(items).toHaveLength(1);
    expect(items[0].subagent!.subagents[0].status).toBe('completed');
  });
});

describe('withTodo', () => {
  const list = [{ id: '1', content: 'x', status: 'pending' as const }];

  it('appends the card once, then updates it in place', () => {
    const next = keyer();
    let items = withTodo([], list, next);
    items = [...items, { key: 'reply', role: 'assistant', text: 'ok' } as ChatItem];
    items = withTodo(items, [{ ...list[0], status: 'completed' }], next);
    expect(items.map((i) => i.role)).toEqual(['todo', 'assistant']);
    expect(items[0].todo![0].status).toBe('completed');
  });

  it('an empty list creates no card, but empties an existing one', () => {
    const next = keyer();
    expect(withTodo([], [], next)).toEqual([]);
    expect(withTodo(withTodo([], list, next), [], next)[0].todo).toEqual([]);
  });
});
