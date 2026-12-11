// src/lib/approval.ts
//
// Pure parsing for the gateway approval flow (docs/contracts/approvals.md).

/** Display fields of an approval prompt (the `approval.request` payload). */
export interface ApprovalView {
  command: string;
  description: string;
  patternKey: string;
  toolName: string;
}

export function approvalView(params: unknown): ApprovalView {
  const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const keys = Array.isArray(p.pattern_keys)
    ? p.pattern_keys.filter((k): k is string => typeof k === 'string' && k.length > 0)
    : [];
  const patternKey = str(p.pattern_key) || keys[0] || '';
  const description = str(p.description);
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  return {
    command: str(p.command),
    // The pattern key is often sent as the description too; the card already shows the key (V8).
    description: patternKey && same(description, patternKey) ? '' : description,
    patternKey,
    toolName: str(p.tool_name),
  };
}

/** Which choices beyond once/deny the prompt offers. The gateway computes `choices`. */
export function approvalChoices(params: unknown): { session: boolean; always: boolean } {
  const choices = (params as { choices?: unknown } | null | undefined)?.choices;
  const offered = new Set<unknown>(Array.isArray(choices) ? choices : []);
  return { session: offered.has('session'), always: offered.has('always') };
}
