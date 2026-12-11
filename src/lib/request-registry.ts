// src/lib/request-registry.ts — live ServerRequest objects by id (contract §4). The reducer
// holds data only; the respond/fail closures live here. Never stores a result value.
import type { ServerRequest } from '@/vendor/hermes-gateway';

export interface RequestRegistry {
  put(req: ServerRequest): void;
  /** false: unknown id, or nothing reached a socket (then `has(id)` is still true). */
  respond(id: string, result: Record<string, unknown>): boolean;
  fail(id: string, code: number, message: string): boolean;
  has(id: string): boolean;
  drop(id: string): void;
}

export function createRequestRegistry(): RequestRegistry {
  const live = new Map<string, ServerRequest>();
  /** Forget the request only once the answer went out: only an explicit `false` means it did not. */
  function settle(id: string, send: (req: ServerRequest) => boolean | void): boolean {
    const req = live.get(id);
    if (!req || send(req) === false) return false;
    live.delete(id);
    return true;
  }
  return {
    put(req) {
      live.set(req.id, req); // a replay re-delivers the same id: latest delivery wins
    },
    respond(id, result) {
      return settle(id, (req) => req.respond(result));
    },
    fail(id, code, message) {
      return settle(id, (req) => req.fail(code, message));
    },
    has(id) {
      return live.has(id);
    },
    drop(id) {
      live.delete(id);
    },
  };
}
