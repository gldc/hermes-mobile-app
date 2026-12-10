# Wire contracts: approvals, clarify, secret and sudo

hermes-agent `v1.0.0` (`2e0157dd`). Run against a local throwaway gateway with a stub model on
2026-12-10, except sudo (read from source only). App modules: `src/lib/request-router.ts`,
`src/lib/request-answers.ts`, `src/lib/submit.ts`.

## Refusals

Every typed refusal is JSON-RPC error `4001` with the reason in `error.data.reason`
(`RpcError.reason`). Only `not_found`, and `permission_denied` with `data.field: "subscription"`,
mean "resume and retry" (`src/api/stale-session.ts`).

## Submit

`prompt.submit {session_id, text, submission_id, queued: true, clarify_batch: true}`.
The gateway runs a `submission_id` once: resending it after an unknown outcome is safe.
`status: "terminal"` means that submission already ran.

## Approvals (and clarify from turns without `clarify_batch`)

Session prompts: an event, answered by an RPC, listed again in `session.resume.prompts`.

```json
approval.request {"kind": "approval", "prompt_id": "…", "execution_generation": 1,
  "command": "…", "description": "…", "choices": ["once", "deny", "session", "always"], "timeout_s": 300}
approval.respond {"session_id", "execution_generation", "prompt_id", "choice"}

clarify.request  {"kind": "clarify", "prompt_id", "execution_generation", "question", "choices",
  "multi_select", "timeout_s"}
clarify.respond  {"session_id", "execution_generation", "prompt_id", "answer"}
```

- `approval.settled` / `clarify.settled` follow when a prompt closes, for any reason. A replayed
  request is always followed by its settled event.
- A late answer is refused with `stale_generation`; the card reads "No longer open".
- The app renders only the `choices` offered. `session` and `always` sit behind "More options",
  and `always` asks first because it persists to the gateway's `config.yaml`.

## Clarify from the app's own turns

Because the app submits with `clarify_batch: true`, every clarify (also a single question) is a
server request: `clarify {session_id, questions: [{qid, question, choices?, multi_select}]}`,
answered `{answers: {qid: answer}}`; `{}` cancels all. `clarify.lock` locks one answer of a batch.

## Secret and sudo

Server requests, answered `{value}` (`""` declines), re-delivered in `open_requests`, withdrawn
with `request.cancel`. Both time out after 120 s.
