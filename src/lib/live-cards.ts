// src/lib/live-cards.ts — the transcript rows that live events update in place: subagent
// batches and the todo list. Pure; the chat screen owns the item list.
import type { ChatItem } from '@/components/message-row';
import { batchAllDone, emptyBatch, finalizeBatch, reduceSubagentEvent, type SubagentEvent } from './subagent-progress';
import type { TodoItem } from './todo';

/**
 * Apply a `subagent.*` event. Delegation runs in the background: its events keep coming after
 * the parent's reply has completed, so a subagent keeps its card for as long as the screen
 * lives, found by its id. A new one joins the newest card still running, else opens its own.
 * A card seals itself once all its subagents have completed.
 */
export function withSubagentEvent(items: ChatItem[], event: SubagentEvent, now: number, nextKey: () => string): ChatItem[] {
  const id = event.payload?.subagent_id;
  let at = items.findIndex((it) => it.subagent?.subagents.some((s) => s.key === id));
  // Not findLastIndex: not every Hermes engine has it.
  if (at < 0) at = items.reduce((last, it, i) => (it.subagent && !it.subagent.finalized ? i : last), -1);
  const target: ChatItem = at >= 0 ? items[at] : { key: nextKey(), role: 'subagent', text: '' };
  const reduced = reduceSubagentEvent(target.subagent ?? emptyBatch(), event, now);
  const row = { ...target, subagent: { ...reduced, finalized: batchAllDone(reduced) } };
  return at >= 0 ? items.map((it, i) => (i === at ? row : it)) : [...items, row];
}

/** Nothing will update these cards again (the reconnect gave up): stop what still reads running. */
export function sealSubagentCards(items: ChatItem[]): ChatItem[] {
  return items.map((it) => (it.subagent && !it.subagent.finalized ? { ...it, subagent: finalizeBatch(it.subagent) } : it));
}

/** The transcript has one todo card, holding the latest list. */
export function withTodo(items: ChatItem[], todo: TodoItem[], nextKey: () => string): ChatItem[] {
  if (items.some((it) => it.todo)) return items.map((it) => (it.todo ? { ...it, todo } : it));
  return todo.length ? [...items, { key: nextKey(), role: 'todo', text: '', todo }] : items;
}
