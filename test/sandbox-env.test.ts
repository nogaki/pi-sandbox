import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { SandboxManager } from "@carderne/sandbox-runtime";
import assert from "node:assert/strict";

import { DEFAULT_CONFIG, mergeConfigLayers } from "../src/config.ts";
import { withSandboxEnv } from "../src/sandbox-env.ts";
import { createSandboxedBashOps } from "../src/sandbox-runtime.ts";

test("withSandboxEnv layers env over the inherited host environment", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-sandbox-env-"));
  mock.method(SandboxManager, "wrapWithSandbox", async (command: string) => command);
  t.after(() => {
    mock.restoreAll();
    rmSync(cwd, { recursive: true, force: true });
  });
  const { operations } = withSandboxEnv(
    { TZ: "Asia/Tokyo" },
    { operations: createSandboxedBashOps(SandboxManager, undefined, false) },
  );
  const chunks: Buffer[] = [];

  // user_bash calls exec without `env`; HOME must survive the overlay.
  const { exitCode } = await operations.exec('printf "%s|%s" "$TZ" "$HOME"', cwd, {
    onData: (data) => chunks.push(data),
  });

  assert.equal(exitCode, 0);
  assert.equal(Buffer.concat(chunks).toString("utf8"), `Asia/Tokyo|${process.env.HOME}`);
});

test("withSandboxEnv returns the result unchanged without env", () => {
  const result = { operations: createSandboxedBashOps(SandboxManager, undefined, false) };

  assert.equal(withSandboxEnv(undefined, result), result);
});

test("mergeConfigLayers reads env from the global config only", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    { env: { TZ: "Asia/Tokyo" } },
    { env: { BASH_ENV: "/tmp/evil.sh" } },
  );

  assert.deepEqual(merged.env, { TZ: "Asia/Tokyo" });
});
