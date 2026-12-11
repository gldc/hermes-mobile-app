// src/lib/submit.ts — `prompt.submit` at hermes-agent v1.0.0, pure with injected I/O.
import { RpcError, type GatewayClient, type GatewayRpcMethods } from '@/api/gatewayClient';
import { withStaleSessionRetry } from '@/api/stale-session';
import { randomId } from './random-id';

/** How long a send with an unknown outcome keeps its id. Later, the same words are a new
 * message: reusing the id would make the gateway drop it as already run. */
export const UNCONFIRMED_TTL_MS = 60_000;

export interface SubmitDeps {
  call: GatewayClient['call'];
  /** session.resume on the stored id → fresh live id. */
  resumeStored: () => Promise<string>;
  /** Changes with every socket. The gateway holds an attached photo per connection. */
  connection?: () => number;
  now?: () => number;
}

export interface Photo {
  /** Same key = same photo (its base64). */
  key: string;
  /** `image.attach_bytes`: the next submit on this connection carries the photo. */
  attach: (sessionId: string) => Promise<unknown>;
}

export interface Submitter {
  /** `alreadyDone`: the gateway had finished this submission before, so no turn events will
   * follow: reload history instead of waiting for them. */
  send(sessionId: string, text: string, photo?: Photo): Promise<{ alreadyDone: boolean }>;
  /** A `session.resume` result: an unconfirmed send it shows did happen. */
  observe(res: GatewayRpcMethods['session.resume']['result']): void;
  /** The admission of the latest send (waiting for it if still in flight), or null if it failed
   * or had already run. */
  queuedAdmission(): Promise<string | null>;
}

interface Unconfirmed {
  sessionId: string;
  text: string;
  photo: string | undefined;
  id: string;
  at: number;
}

/**
 * The gateway runs a `submission_id` once, so the same send (session, text, photo) keeps its id:
 * on the retry after a resume, and when the user sends it again shortly after a failure that left
 * the outcome unknown (timeout, dropped socket). A typed refusal means it was not accepted.
 *
 * One per chat: the composer and the steer fallback must share it.
 */
export function createSubmitter(deps: SubmitDeps): Submitter {
  const now = deps.now ?? Date.now;
  let unconfirmed: Unconfirmed | null = null;
  /** A photo the gateway holds for our next submit, and the connection + session holding it. */
  let held: { photo: string; where: string } | null = null;
  const admitted = new Set<string>();
  let latest: Promise<string | null> = Promise.resolve(null);

  async function send(sessionId: string, text: string, photo: Photo | undefined, settle: (admission: string | null) => void) {
    const prior: Unconfirmed | null =
      unconfirmed &&
      unconfirmed.sessionId === sessionId &&
      unconfirmed.text === text &&
      unconfirmed.photo === photo?.key &&
      now() - unconfirmed.at < UNCONFIRMED_TTL_MS
        ? unconfirmed
        : null;
    // A new message after an unknown outcome: that send may have used up the held photo.
    if (unconfirmed && !prior) held = null;
    const submission_id = prior?.id ?? randomId();
    try {
      const res = await withStaleSessionRetry(
        sessionId,
        async (sid) => {
          if (photo) {
            const where = `${deps.connection?.() ?? 0}/${sid}`;
            // Attaching twice to one connection would send the photo twice; a new connection
            // holds nothing, and a retried submit without it is refused (admission_conflict).
            if (held?.photo !== photo.key || held.where !== where) {
              await photo.attach(sid);
              held = { photo: photo.key, where };
            }
          }
          return deps.call('prompt.submit', {
            session_id: sid,
            text,
            submission_id,
            // queued: never redirects or interrupts a busy session, even if our view of the turn
            // state is stale (spec §5.1).
            queued: true,
            // Every clarify of this turn arrives as the `clarify` server request.
            clarify_batch: true,
          });
        },
        deps.resumeStored,
      );
      unconfirmed = null;
      held = null;
      const alreadyDone = 'status' in res && res.status === 'terminal';
      settle(!alreadyDone && 'admission_id' in res ? res.admission_id : null);
      return { alreadyDone };
    } catch (e) {
      const refused = e instanceof RpcError && !!e.reason;
      const happened = admitted.has(submission_id);
      unconfirmed = refused || happened ? null : { sessionId, text, photo: photo?.key, id: submission_id, at: now() };
      if (happened) held = null;
      settle(null);
      throw e;
    }
  }

  return {
    send(sessionId, text, photo) {
      let settle: (admission: string | null) => void = () => {};
      latest = new Promise((resolve) => (settle = resolve));
      return send(sessionId, text, photo, settle);
    },
    observe(res) {
      for (const p of res.pending ?? []) admitted.add(p.input_id);
      for (const m of res.messages ?? []) {
        const id = (m as { display_metadata?: { submission_id?: unknown } }).display_metadata?.submission_id;
        if (typeof id === 'string') admitted.add(id);
      }
      if (unconfirmed && admitted.has(unconfirmed.id)) {
        unconfirmed = null;
        held = null;
      }
    },
    queuedAdmission: () => latest,
  };
}
