// src/api/sessions.ts — session management (rename / archive / delete).
// Contract: docs/contracts/sessions-extra.md → "Rename, archive, delete".
//
// Every mutation names the revision it was made against (and delete the execution generation),
// read just before from the mutation snapshot, plus a request id that makes a resend safe.
// All accept an optional `profile` target (body field on PATCH, query param elsewhere) for
// sessions living in another local profile's state.db.
import { randomId } from '@/lib/random-id';
import { profileQuery } from './profiles';
import { AuthError, HttpError, type RestClient } from './restClient';

export interface RenameResponse {
  ok: boolean;
  /** Current title after the update; empty/null when cleared. */
  title: string | null;
}

interface MutationSnapshot {
  exists: boolean;
  runtime_revision: number;
  runtime_generation: number;
}

const REFUSALS: Record<string, string> = {
  revision_conflict: 'This chat changed meanwhile. Try again.',
  stale_generation: 'This chat changed meanwhile. Try again.',
  session_busy: 'This chat is busy. Try again when its reply has finished.',
  not_found: 'This chat no longer exists.',
};

const sessionPath = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}`;

const isConflict = (e: unknown) =>
  e instanceof HttpError && e.status === 409 && (e.message === 'revision_conflict' || e.message === 'stale_generation');

/** The gateway may or may not have applied it: no response arrived (status 0 = our timeout). */
const outcomeUnknown = (e: unknown) => !(e instanceof AuthError) && (!(e instanceof HttpError) || e.status === 0);

/**
 * Snapshot, then `send`. No answer → the identical request once more (same request id, so it
 * applies once). A revision/generation conflict → a new snapshot and a new request, once.
 */
async function mutate<T>(
  client: Pick<RestClient, 'get'>,
  sessionId: string,
  profile: string | null | undefined,
  send: (identity: { request_id: string; expected_revision: number }, generation: number) => Promise<T>,
): Promise<T> {
  const attempt = async () => {
    const snap = await client.get<MutationSnapshot>(`${sessionPath(sessionId)}/mutation-snapshot${profileQuery(profile, '?')}`);
    // A gone session has no generation to name; sending the mutation anyway answers 422.
    if (snap.exists === false) throw new HttpError(404, 'not_found');
    const identity = { request_id: randomId(), expected_revision: snap.runtime_revision };
    try {
      return await send(identity, snap.runtime_generation);
    } catch (e) {
      if (!outcomeUnknown(e)) throw e;
      return send(identity, snap.runtime_generation);
    }
  };
  try {
    try {
      return await attempt();
    } catch (e) {
      if (!isConflict(e)) throw e;
      return await attempt();
    }
  } catch (e) {
    if (e instanceof HttpError && REFUSALS[e.message]) throw new HttpError(e.status, REFUSALS[e.message]);
    throw e;
  }
}

type MutationClient<K extends 'patch' | 'del'> = Pick<RestClient, 'get' | K>;

/** Rename a session. An empty title clears it (server-side semantics). */
export function renameSession(
  client: MutationClient<'patch'>,
  sessionId: string,
  title: string,
  profile?: string | null,
): Promise<RenameResponse> {
  return mutate(client, sessionId, profile, (identity) =>
    client.patch<RenameResponse>(sessionPath(sessionId), { title, ...(profile ? { profile } : {}), ...identity }),
  );
}

/** Archive or unarchive a session (soft-hide). */
export function setSessionArchived(
  client: MutationClient<'patch'>,
  sessionId: string,
  archived: boolean,
  profile?: string | null,
): Promise<{ ok: boolean; archived?: boolean }> {
  return mutate(client, sessionId, profile, (identity) =>
    client.patch<{ ok: boolean; archived?: boolean }>(sessionPath(sessionId), {
      archived,
      ...(profile ? { profile } : {}),
      ...identity,
    }),
  );
}

/** Permanently delete a session. `already_absent`: it was already gone. */
export function deleteSession(
  client: MutationClient<'del'>,
  sessionId: string,
  profile?: string | null,
): Promise<{ ok: boolean; already_absent?: boolean }> {
  return mutate<{ ok: boolean; already_absent?: boolean }>(client, sessionId, profile, ({ request_id, expected_revision }, generation) => {
    const query =
      `?request_id=${request_id}&expected_revision=${expected_revision}&expected_generation=${generation}` +
      profileQuery(profile, '&');
    return client.del<{ ok: boolean; already_absent?: boolean }>(`${sessionPath(sessionId)}${query}`);
  }).catch((e) => {
    if (e instanceof HttpError && e.status === 404) return { ok: true, already_absent: true };
    throw e;
  });
}
