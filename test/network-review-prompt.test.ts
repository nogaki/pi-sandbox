import test from "node:test";

import assert from "node:assert/strict";

import { buildNetworkReviewPrompt } from "../src/network-review.ts";

test("the review prompt sends the whole command to the reviewer", () => {
  const command = [
    "curl https://docs.example.org/",
    `HEAD_SENTINEL ${"a".repeat(4000)}`,
    "MIDDLE_SENTINEL",
    `${"b".repeat(4000)} TAIL_SENTINEL`,
  ].join(" ");

  const prompt = buildNetworkReviewPrompt({
    command,
    host: "docs.example.org",
    port: 443,
  });

  // The reviewer decides on the exact command, so shortening it hides the part
  // that may explain the destination (or exfiltrate data).
  assert.ok(prompt.includes(command), "the reviewer must receive the full command unchanged");
  assert.ok(
    !prompt.includes("characters omitted"),
    "the prompt must not announce a shortened command",
  );
});
