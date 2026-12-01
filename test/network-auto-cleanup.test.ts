import type { ISandboxManager, SandboxRuntimeConfig } from "@carderne/sandbox-runtime";

import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import assert from "node:assert/strict";

const FACTORY_KEY = Symbol.for("pi-sandbox.test.auto-manager-factory");
const runtimeEntry = import.meta.resolve("@carderne/sandbox-runtime");

// createSandboxedBashOps creates its own manager for auto review. Replace only
// that export so the test can observe the dedicated manager's lifecycle; every
// other runtime export still comes from the installed package.
const fakeRuntimeSource = `
const factoryKey = Symbol.for("pi-sandbox.test.auto-manager-factory");
export * from ${JSON.stringify(runtimeEntry)};
export function createSandboxManager() {
  const factory = globalThis[factoryKey];
  if (typeof factory !== "function") throw new Error("no fake auto manager installed");
  return factory();
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "@carderne/sandbox-runtime") return nextResolve(specifier, context);
    return {
      url: `data:text/javascript,${encodeURIComponent(fakeRuntimeSource)}`,
      shortCircuit: true,
    };
  },
});

const { createSandboxedBashOps } = await import("../src/sandbox-runtime.ts");

type AutoOptions = NonNullable<Parameters<typeof createSandboxedBashOps>[3]>;

function tempCwd(t: TestContext): string {
  const cwd = mkdtempSync(join(tmpdir(), "pi-sandbox-auto-cleanup-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

interface DedicatedManagerSpy {
  counts: { initialize: number; cleanup: number; reset: number };
}

function installDedicatedManager(): DedicatedManagerSpy {
  const counts = { initialize: 0, cleanup: 0, reset: 0 };
  const manager = {
    initialize: async () => {
      counts.initialize += 1;
    },
    getConfig: () => ({ network: {}, filesystem: { disabled: true } }),
    getSocksProxyPort: () => undefined,
    wrapWithSandbox: async (command: string) => command,
    cleanupAfterCommand: () => {
      counts.cleanup += 1;
    },
    reset: async () => {
      counts.reset += 1;
    },
  } as unknown as ISandboxManager;
  (globalThis as unknown as Record<symbol, unknown>)[FACTORY_KEY] = () => manager;
  return { counts };
}

function sharedManager(): ISandboxManager {
  return {
    getConfig: () => undefined,
    getSocksProxyPort: () => undefined,
    cleanupAfterCommand: () => {},
    wrapWithSandbox: async (command: string) => command,
  } as unknown as ISandboxManager;
}

function autoOptions(
  onApproval: (signal: AbortSignal | undefined) => void = () => {},
): AutoOptions {
  return {
    // Filesystem disabled and no domain rules: initialize is cheap and wraps
    // without bwrap, so the lifecycle, not the sandbox, is what this tests.
    runtimeConfig: { network: {}, filesystem: { disabled: true } } as SandboxRuntimeConfig,
    createApproval: (_command, signal) => {
      onApproval(signal);
      return async () => true;
    },
  };
}

test("auto exec cleans up its dedicated manager exactly once after a successful wrap", async (t) => {
  const cwd = tempCwd(t);
  const dedicated = installDedicatedManager();

  const { exitCode } = await createSandboxedBashOps(
    sharedManager(),
    undefined,
    false,
    autoOptions(),
  ).exec("true", cwd, { onData: () => {} });

  assert.equal(exitCode, 0);
  assert.equal(dedicated.counts.initialize, 1);
  assert.equal(
    dedicated.counts.cleanup,
    1,
    "cleanupAfterCommand must run once for the command the dedicated manager wrapped",
  );
  assert.equal(dedicated.counts.reset, 1, "the dedicated manager must still be torn down");
});

test("auto exec cancels the reviewer when the command finishes", async (t) => {
  const cwd = tempCwd(t);
  installDedicatedManager();
  let reviewSignal: AbortSignal | undefined;

  const { exitCode } = await createSandboxedBashOps(
    sharedManager(),
    undefined,
    false,
    autoOptions((signal) => {
      reviewSignal = signal;
    }),
  ).exec("true", cwd, { onData: () => {} });

  assert.equal(exitCode, 0);
  assert.ok(reviewSignal);
  assert.equal(reviewSignal.aborted, true, "a verdict after the command ended must not be usable");
});
