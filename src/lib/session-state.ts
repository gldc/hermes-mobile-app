// src/lib/session-state.ts — what v1.0.0 makes a client carry per live session. Controls are fenced
// by `execution_generation` (moves when a turn starts and on a model switch) and edits by `revision`
// (moves when a turn completes and on every mutation). Both only ever grow, so a replayed or late
// frame is ignored by taking the max.
import { withProfile } from '@/api/profiles';
import type { CanonicalCreateParams, GatewayEvent } from '@/vendor/hermes-gateway';

export interface SessionRecord {
  executionGeneration: number;
  revision: number;
}

interface Stamp {
  execution_generation?: number | null;
  revision?: number | null;
}

export interface SessionState {
  get(sessionId: string): SessionRecord | undefined;
  /** A create/resume/mutation result, or anything else carrying the two numbers. */
  note(sessionId: string, stamp: Stamp): void;
  noteEvent(e: GatewayEvent): void;
}

/** The events whose payload `revision` is the SESSION's (`todo.updated` counts its own). */
const SESSION_STAMPED = new Set(['session.info', 'session.updated']);

export function createSessionState(): SessionState {
  const records = new Map<string, SessionRecord>();
  const max = (a: number, b: number | null | undefined) => (typeof b === 'number' && b > a ? b : a);

  function note(sessionId: string, stamp: Stamp): void {
    if (!sessionId) return;
    const prev = records.get(sessionId) ?? { executionGeneration: 0, revision: 0 };
    records.set(sessionId, {
      executionGeneration: max(prev.executionGeneration, stamp.execution_generation),
      revision: max(prev.revision, stamp.revision),
    });
  }

  return {
    get: (sessionId) => records.get(sessionId),
    note,
    noteEvent(e) {
      if (!e.session_id) return;
      if (typeof e.execution_generation === 'number') note(e.session_id, { execution_generation: e.execution_generation });
      if (SESSION_STAMPED.has(e.type)) note(e.session_id, (e.payload ?? {}) as Stamp);
    },
  };
}

/** `session.create` params. Source `tui`, never `gui`: only a `gui` session routes the agent's
 * cron results to the Inbox, and v1.0.0 would otherwise assign `cli`. */
export function newSessionParams(profile: string | null): CanonicalCreateParams {
  return withProfile({ source: 'tui' as const }, profile);
}
