import test from "node:test";

import assert from "node:assert/strict";

import {
  createNetworkApproval,
  parseNetworkReview,
  validNetworkDestination,
} from "../src/network-review.ts";

test("validNetworkDestination accepts exact DNS names and a numeric port only", () => {
  assert.equal(validNetworkDestination("docs.example.org", 443), true);
  assert.equal(validNetworkDestination("EXAMPLE.ORG", 1), true);
  assert.equal(validNetworkDestination("example.org", 65535), true);

  for (const host of [
    "*",
    "*.example.org",
    "example.org:443",
    "https://example.org",
    "127.0.0.1",
    "2130706433",
    "0x7f.0x1",
    "[::1]",
    "localhost",
    "foo.local",
    "a\0.example.org",
    "a..org",
    "-a.example.org",
  ]) {
    assert.equal(validNetworkDestination(host, 443), false, host);
  }

  for (const port of [0, 65536, 1.5, "443" as unknown as number]) {
    assert.equal(validNetworkDestination("example.org", port), false, String(port));
  }
});

test("parseNetworkReview accepts only the strict review JSON", () => {
  assert.deepEqual(parseNetworkReview('{"allow":true,"reason":"Requested documentation"}'), {
    allow: true,
    reason: "Requested documentation",
  });
  assert.deepEqual(parseNetworkReview('{"allow":false,"reason":"Not requested"}'), {
    allow: false,
    reason: "Not requested",
  });

  for (const text of [
    "{broken",
    "null",
    "[]",
    '"allow"',
    '```json\n{"allow":true,"reason":"Requested documentation"}\n```',
    '{"allow":"true","reason":"Requested documentation"}',
    '{"allow":true}',
    '{"allow":true,"reason":""}',
    '{"allow":true,"reason":"Requested documentation","extra":true}',
  ]) {
    assert.equal(parseNetworkReview(text), undefined, text);
  }
});

test("network approvals are bound to one command and one exact host:port", async () => {
  const command = "curl https://docs.example.org/guide";
  const calls: Array<{ command: string; host: string; port: number }> = [];
  const review = async (request: { command: string; host: string; port: number }) => {
    calls.push(request);
    const allow =
      request.command === command && request.host === "docs.example.org" && request.port === 443;
    return JSON.stringify({
      allow,
      reason: allow ? "Requested documentation" : "Not requested",
    });
  };

  const approval = createNetworkApproval(command, review);
  assert.equal(await approval({ host: "docs.example.org", port: 443 }), true);
  // The same host on another port is a different destination.
  assert.equal(await approval({ host: "docs.example.org", port: 80 }), false);
  assert.equal(await approval({ host: "other.example.org", port: 443 }), false);
  assert.deepEqual(
    calls.map(({ command: requestedCommand, host, port }) => `${requestedCommand} ${host}:${port}`),
    [
      `${command} docs.example.org:443`,
      `${command} docs.example.org:80`,
      `${command} other.example.org:443`,
    ],
  );

  // An approval created for another command does not inherit this command's grant.
  const other = createNetworkApproval("curl https://other.example.org/", review);
  assert.equal(await other({ host: "docs.example.org", port: 443 }), false);
});

test("network approvals fail closed without a usable review", async () => {
  const command = "curl https://docs.example.org/guide";
  const destination = { host: "docs.example.org", port: 443 };

  for (const reply of [
    undefined,
    "{broken",
    '{"allow":true}',
    '{"allow":true,"reason":"Requested documentation","extra":true}',
  ]) {
    const approval = createNetworkApproval(command, async () => reply);
    assert.equal(await approval(destination), false, String(reply));
  }

  const denied = createNetworkApproval(
    command,
    async () => '{"allow":false,"reason":"Not requested"}',
  );
  assert.equal(await denied(destination), false);

  const failed = createNetworkApproval(command, async () => {
    throw new Error("review unavailable");
  });
  assert.equal(await failed(destination), false);

  let reviews = 0;
  const approval = createNetworkApproval(command, async () => {
    reviews++;
    return '{"allow":true,"reason":"Requested documentation"}';
  });
  assert.equal(await approval({ host: "127.0.0.1", port: 443 }), false);
  assert.equal(await approval({ host: "docs.example.org", port: 0 }), false);
  assert.equal(reviews, 0);
});
