import test from "node:test";

import assert from "node:assert/strict";

import { DEFAULT_CONFIG, mergeConfigLayers } from "../src/config.ts";

test("allowUnsandboxed is off by default and only the global config can enable it", () => {
  assert.equal(DEFAULT_CONFIG.allowUnsandboxed, false);
  assert.equal(mergeConfigLayers(DEFAULT_CONFIG, {}, {}).allowUnsandboxed, false);

  assert.equal(
    mergeConfigLayers(DEFAULT_CONFIG, { allowUnsandboxed: true }, {}).allowUnsandboxed,
    true,
  );
  assert.equal(
    mergeConfigLayers(DEFAULT_CONFIG, {}, { allowUnsandboxed: true }).allowUnsandboxed,
    false,
    "a project config must not enable the unsandboxed escape hatch",
  );
  assert.equal(
    mergeConfigLayers(DEFAULT_CONFIG, { allowUnsandboxed: true }, { allowUnsandboxed: false })
      .allowUnsandboxed,
    true,
    "a project config must not revoke a global grant",
  );
  assert.equal(
    mergeConfigLayers(DEFAULT_CONFIG, { allowUnsandboxed: false }, { allowUnsandboxed: true })
      .allowUnsandboxed,
    false,
  );
});

test("allowUnsandboxed accepts only the boolean true", () => {
  assert.equal(
    mergeConfigLayers(DEFAULT_CONFIG, { allowUnsandboxed: "true" as unknown as boolean }, {})
      .allowUnsandboxed,
    false,
    "a truthy non-boolean value must not enable the escape hatch",
  );
});
