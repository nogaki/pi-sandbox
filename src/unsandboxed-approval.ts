export interface UnsandboxedApprovalRequest {
  /** Raw command text, exactly as it will be re-run. */
  command: string;
  cwd: string;
  /** Distinguishes an omitted timeout from an explicit one. */
  timeoutPresent: boolean;
  timeout?: unknown;
  sessionId?: string;
  /** Shell and prefix snapshot: a changed execution plan needs a new approval. */
  shellPath?: string;
  commandPrefix?: string;
}

export type UnsandboxedApprovalState = "pending" | "approved" | "consumed" | "refused";

export interface UnsandboxedApproval {
  id: string;
  request: UnsandboxedApprovalRequest;
  state: UnsandboxedApprovalState;
}

export function sameUnsandboxedRequest(
  a: UnsandboxedApprovalRequest,
  b: UnsandboxedApprovalRequest,
): boolean {
  return (
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.timeoutPresent === b.timeoutPresent &&
    (!a.timeoutPresent || Object.is(a.timeout, b.timeout)) &&
    a.sessionId === b.sessionId &&
    a.shellPath === b.shellPath &&
    a.commandPrefix === b.commandPrefix
  );
}

export function requestUnsandboxedApproval(
  approvals: Map<string, UnsandboxedApproval>,
  id: string,
  request: UnsandboxedApprovalRequest,
): UnsandboxedApproval {
  const record: UnsandboxedApproval = { id, request: { ...request }, state: "pending" };
  approvals.set(id, record);
  return record;
}

/** Approve only the exact pending request; a mismatch never changes the record. */
export function approveUnsandboxedApproval(
  approvals: Map<string, UnsandboxedApproval>,
  id: string,
  request: UnsandboxedApprovalRequest,
): boolean {
  const record = approvals.get(id);
  if (!record || record.state !== "pending" || !sameUnsandboxedRequest(record.request, request)) {
    return false;
  }
  record.state = "approved";
  return true;
}

/** Refusal is terminal: the record can never be approved or consumed afterwards. */
export function refuseUnsandboxedApproval(
  approvals: Map<string, UnsandboxedApproval>,
  id: string,
): boolean {
  const record = approvals.get(id);
  if (!record || (record.state !== "pending" && record.state !== "approved")) return false;
  record.state = "refused";
  return true;
}

/** Consume an approved exact request once; later calls fail. */
export function consumeUnsandboxedApproval(
  approvals: Map<string, UnsandboxedApproval>,
  id: string,
  request: UnsandboxedApprovalRequest,
): boolean {
  const record = approvals.get(id);
  if (!record || record.state !== "approved" || !sameUnsandboxedRequest(record.request, request)) {
    return false;
  }
  record.state = "consumed";
  return true;
}
