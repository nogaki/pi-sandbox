import { readFileSync } from "node:fs";
import test from "node:test";

import assert from "node:assert/strict";

import { DEFAULT_CONFIG, mergeConfigLayers } from "../src/config.ts";

type ConfigLayer = Parameters<typeof mergeConfigLayers>[1];

function approvalMode(global: Record<string, unknown>, project: Record<string, unknown> = {}) {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    global as unknown as ConfigLayer,
    project as unknown as ConfigLayer,
  );
  return (merged.network as unknown as Record<string, unknown> | undefined)?.approvalMode;
}

test("network.approvalMode defaults to ask and only the global config can set it", () => {
  assert.equal(
    (DEFAULT_CONFIG.network as unknown as Record<string, unknown> | undefined)?.approvalMode,
    "ask",
    "the built-in default must ask before reviewing",
  );
  assert.equal(approvalMode({}), "ask");
  assert.equal(approvalMode({ network: { approvalMode: "auto" } }), "auto");
  assert.equal(approvalMode({ network: { approvalMode: "ask" } }), "ask");
  assert.equal(
    approvalMode({}, { network: { approvalMode: "auto" } }),
    "ask",
    "a project config must not enable automatic review",
  );
  assert.equal(
    approvalMode({ network: { approvalMode: "auto" } }, { network: { approvalMode: "ask" } }),
    "auto",
    "a project config must not revoke a global auto setting",
  );
});

test("malformed network.approvalMode values fall back to ask", () => {
  for (const invalid of ["automatic", true, 1, null, ["auto"], { mode: "auto" }]) {
    assert.equal(
      approvalMode({ network: { approvalMode: invalid } }),
      "ask",
      `global approvalMode=${JSON.stringify(invalid)} must not enable automatic review`,
    );
    assert.equal(
      approvalMode({}, { network: { approvalMode: invalid } }),
      "ask",
      `project approvalMode=${JSON.stringify(invalid)} must not enable automatic review`,
    );
  }
});

test("README documents approvalMode, the session switch, and Ubuntu 26.04", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

  assert.match(readme, /network\.approvalMode/, "README must document network.approvalMode");
  assert.match(readme, /\/sandbox network auto\|ask/, "README usage must list /sandbox network");
  assert.match(readme, /Ubuntu 26\.04/, "README must state the supported Ubuntu release");
});
