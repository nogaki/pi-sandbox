import test from "node:test";

import assert from "node:assert/strict";

import { paginateApprovals, paginateText } from "../src/approval-paging.ts";
import {
  approveUnsandboxedApproval,
  consumeUnsandboxedApproval,
  refuseUnsandboxedApproval,
  requestUnsandboxedApproval,
  sameUnsandboxedRequest,
  type UnsandboxedApproval,
  type UnsandboxedApprovalRequest,
} from "../src/unsandboxed-approval.ts";

/**
 * Implementation contract:
 *
 * src/unsandboxed-approval.ts
 *   requestUnsandboxedApproval(approvals, id, request): UnsandboxedApproval
 *   approveUnsandboxedApproval(approvals, id, request): boolean
 *   refuseUnsandboxedApproval(approvals, id): boolean
 *   consumeUnsandboxedApproval(approvals, id, request): boolean
 *   sameUnsandboxedRequest(a, b): boolean
 *
 * An approval starts pending. Approving requires the exact request (raw
 * command, cwd, timeout presence/value, and session). Consuming is allowed
 * only for an approved exact request and succeeds once. Refusal is terminal.
 * A mismatch never changes the stored record.
 *
 * src/approval-paging.ts
 *   paginateText(text, pageSize): string[]
 *   paginateApprovals(items, page, pageSize): { items, page, pageCount }
 *
 * Text pages concatenate back to the exact input, so the tail of a long
 * command is reachable, and they end on grapheme boundaries: `pageSize`
 * counts graphemes, never splitting a ZWJ sequence, combining mark, flag, or
 * surrogate pair. Item pages use zero-based indexes, clamp to the available
 * range, and never modify the input array.
 */

const request: UnsandboxedApprovalRequest = {
  command: "printf 'raw\\n'  ",
  cwd: "/work/project",
  timeoutPresent: true,
  timeout: 23,
  sessionId: "session-a",
};

const mismatches: Array<[string, UnsandboxedApprovalRequest]> = [
  ["raw command", { ...request, command: `${request.command} ` }],
  ["cwd", { ...request, cwd: `${request.cwd}/elsewhere` }],
  ["omitted timeout", { ...request, timeoutPresent: false }],
  ["timeout value", { ...request, timeout: 24 }],
  ["session", { ...request, sessionId: "session-b" }],
];

function emptyApprovals(): Map<string, UnsandboxedApproval> {
  return new Map<string, UnsandboxedApproval>();
}

test("approval binding requires the exact command, cwd, timeout presence/value, and session", () => {
  assert.equal(sameUnsandboxedRequest(request, { ...request }), true);

  for (const [name, variant] of mismatches) {
    assert.equal(sameUnsandboxedRequest(request, variant), false, name);
  }

  const omitted = { ...request, timeoutPresent: false, timeout: undefined };
  assert.equal(sameUnsandboxedRequest(omitted, { ...omitted }), true);
  assert.equal(
    sameUnsandboxedRequest(omitted, { ...request, timeoutPresent: true, timeout: 23 }),
    false,
    "an omitted timeout is not the same request as an explicit timeout",
  );
});

test("an approval is single-use and bound to the exact request", () => {
  const approvals = emptyApprovals();
  const record = requestUnsandboxedApproval(approvals, "approval-1", request);
  assert.equal(record.id, "approval-1");
  assert.equal(record.state, "pending");
  assert.equal(approvals.get("approval-1"), record);
  assert.equal(
    consumeUnsandboxedApproval(approvals, "approval-1", request),
    false,
    "a pending approval must not be consumed",
  );

  for (const [name, variant] of mismatches) {
    assert.equal(
      approveUnsandboxedApproval(approvals, "approval-1", variant),
      false,
      `approval must reject a mismatched ${name}`,
    );
  }
  assert.equal(approveUnsandboxedApproval(approvals, "missing", request), false);
  assert.equal(approvals.get("approval-1")?.state, "pending");

  assert.equal(approveUnsandboxedApproval(approvals, "approval-1", request), true);
  assert.equal(approvals.get("approval-1")?.state, "approved");

  assert.equal(
    consumeUnsandboxedApproval(approvals, "approval-1", { ...request, command: "other" }),
    false,
    "a mismatched retry must not consume the grant",
  );
  assert.equal(approvals.get("approval-1")?.state, "approved");

  assert.equal(consumeUnsandboxedApproval(approvals, "approval-1", request), true);
  assert.equal(
    consumeUnsandboxedApproval(approvals, "approval-1", request),
    false,
    "the grant must not be reusable",
  );
  assert.equal(approveUnsandboxedApproval(approvals, "approval-1", request), false);
});

test("refusal is terminal and cannot be approved or consumed later", () => {
  const approvals = emptyApprovals();
  requestUnsandboxedApproval(approvals, "approval-2", request);

  assert.equal(refuseUnsandboxedApproval(approvals, "missing"), false);
  assert.equal(refuseUnsandboxedApproval(approvals, "approval-2"), true);
  assert.equal(approveUnsandboxedApproval(approvals, "approval-2", request), false);
  assert.equal(consumeUnsandboxedApproval(approvals, "approval-2", request), false);
  assert.equal(refuseUnsandboxedApproval(approvals, "approval-2"), false);
});

test("paging one request never approves a different pending request", () => {
  const approvals = emptyApprovals();
  requestUnsandboxedApproval(approvals, "approval-a", request);
  const other = { ...request, command: "touch /tmp/other" };
  requestUnsandboxedApproval(approvals, "approval-b", other);

  const page = paginateApprovals([...approvals.values()], 1, 1);
  assert.equal(page.items[0]?.id, "approval-b");

  assert.equal(approveUnsandboxedApproval(approvals, page.items[0]!.id, other), true);
  assert.equal(approvals.get("approval-a")?.state, "pending");
  assert.equal(consumeUnsandboxedApproval(approvals, "approval-a", request), false);
  assert.equal(consumeUnsandboxedApproval(approvals, "approval-b", other), true);
});

test("long approval text is paged through the final tail without loss", () => {
  const head = "HEAD:";
  const tail = ":TAIL";
  const text = `${head}${"a".repeat(500)}${tail}`;
  const pages = paginateText(text, 32);

  assert.ok(pages.length > 1, "a long command must need more than one page");
  assert.equal(pages.join(""), text, "concatenated pages must reproduce the exact text");
  assert.ok(
    pages.every((page) => Array.from(page).length <= 32),
    "each page must respect the page size",
  );
  assert.ok(pages[0]?.startsWith(head), "the first page must show the beginning");
  assert.ok(pages.at(-1)?.endsWith(tail), "the last page must show the end");
});

test("text pagination keeps code points intact", () => {
  const text = "😀漢".repeat(5);
  const pages = paginateText(text, 2);

  assert.equal(pages.join(""), text);
  assert.ok(
    pages.every((page) => {
      const length = Array.from(page).length;
      return length > 0 && length <= 2;
    }),
  );
  for (const page of pages) {
    assert.doesNotMatch(page, /^[\uDC00-\uDFFF]/, "a page must not start with a low surrogate");
    assert.doesNotMatch(page, /[\uD800-\uDBFF]$/, "a page must not end with a high surrogate");
  }
});

test("text pagination never splits ZWJ sequences or combining marks across pages", () => {
  // Every grapheme below is several code points long.
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}"; // ZWJ family emoji
  const accented = "e\u0301"; // e + combining acute
  const flag = "\u{1F1EF}\u{1F1F5}"; // regional-indicator pair
  const text = `${family}${accented}${flag}${family}${accented}`;

  const pages = paginateText(text, 2);

  assert.equal(pages.join(""), text, "concatenated pages must reproduce the exact text");
  assert.deepEqual(
    pages,
    [`${family}${accented}`, `${flag}${family}`, accented],
    "pages must hold two whole graphemes at a time, never a fragment",
  );

  const boundaries = new Set<number>([text.length]);
  for (const { index } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
    boundaries.add(index);
  }
  let offset = 0;
  for (const page of pages) {
    assert.ok(boundaries.has(offset), `page must start on a grapheme boundary at ${offset}`);
    offset += page.length;
    assert.ok(boundaries.has(offset), `page must end on a grapheme boundary at ${offset}`);
  }
  assert.equal(offset, text.length, "pages must cover the whole text");

  const single = paginateText(text, 1);
  assert.deepEqual(
    single,
    [family, accented, flag, family, accented],
    "a page size of one grapheme must yield exactly the whole graphemes",
  );
  assert.equal(single.join(""), text);
});

test("multiple approvals page without duplication, loss, or mutation", () => {
  const records = Array.from({ length: 5 }, (_, index) => ({ id: `approval-${index}` }));
  const ids = (items: Array<{ id: string }>) => items.map(({ id }) => id);

  const first = paginateApprovals(records, 0, 2);
  assert.equal(first.page, 0);
  assert.equal(first.pageCount, 3);
  assert.deepEqual(ids(first.items), ["approval-0", "approval-1"]);
  assert.equal(first.items[0], records[0], "paging must keep the exact record");

  const middle = paginateApprovals(records, 1, 2);
  assert.equal(middle.page, 1);
  assert.deepEqual(ids(middle.items), ["approval-2", "approval-3"]);

  const last = paginateApprovals(records, 2, 2);
  assert.equal(last.page, 2);
  assert.deepEqual(ids(last.items), ["approval-4"]);

  assert.deepEqual(
    [...first.items, ...middle.items, ...last.items].map(({ id }) => id),
    records.map(({ id }) => id),
    "every request must appear exactly once across pages",
  );
  assert.deepEqual(
    records.map(({ id }) => id),
    ["approval-0", "approval-1", "approval-2", "approval-3", "approval-4"],
    "paging must not mutate the input",
  );
});

test("item paging clamps out-of-range pages and keeps an empty list a single page", () => {
  const records = Array.from({ length: 5 }, (_, index) => ({ id: `approval-${index}` }));

  const high = paginateApprovals(records, 99, 2);
  assert.equal(high.page, 2);
  assert.deepEqual(
    high.items.map(({ id }) => id),
    ["approval-4"],
  );

  const low = paginateApprovals(records, -1, 2);
  assert.equal(low.page, 0);
  assert.deepEqual(
    low.items.map(({ id }) => id),
    ["approval-0", "approval-1"],
  );

  const empty = paginateApprovals([], 4, 2);
  assert.equal(empty.pageCount, 1);
  assert.equal(empty.page, 0);
  assert.deepEqual(empty.items, []);
});
