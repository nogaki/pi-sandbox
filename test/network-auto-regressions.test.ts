import type {
  ISandboxManager,
  NetworkHostPattern,
  SandboxRuntimeConfig,
} from "@carderne/sandbox-runtime";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import assert from "node:assert/strict";

const FACTORY_KEY = Symbol.for("pi-sandbox.test.auto-manager-factory");
const runtimeEntry = import.meta.resolve("@carderne/sandbox-runtime");

// Replace only createSandboxManager so these tests can drive the dedicated
// per-command manager that auto review creates. Every other runtime export is
// the installed package.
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

const { buildRuntimeConfig, createSandboxedBashOps } = await import("../src/sandbox-runtime.ts");
const { DEFAULT_CONFIG, mergeConfigLayers } = await import("../src/config.ts");

type AutoOptions = NonNullable<Parameters<typeof createSandboxedBashOps>[3]>;
type Approval = (destination: NetworkHostPattern) => Promise<boolean>;

function tempCwd(t: TestContext): string {
  const cwd = mkdtempSync(join(tmpdir(), "pi-sandbox-auto-regressions-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface DedicatedManagerSpy {
  counts: { initialize: number; cleanup: number; reset: number; wrap: number };
  approval?: Approval;
}

function installFakeManager(initialize: () => Promise<void> = async () => {}): DedicatedManagerSpy {
  const spy: DedicatedManagerSpy = {
    counts: { initialize: 0, cleanup: 0, reset: 0, wrap: 0 },
  };
  const manager = {
    initialize: async (_config: SandboxRuntimeConfig, approval: Approval) => {
      spy.counts.initialize += 1;
      spy.approval = approval;
      await initialize();
    },
    getConfig: () => ({ network: {}, filesystem: { disabled: true } }),
    getSocksProxyPort: () => undefined,
    wrapWithSandbox: async (command: string) => {
      spy.counts.wrap += 1;
      return command;
    },
    cleanupAfterCommand: () => {
      spy.counts.cleanup += 1;
    },
    reset: async () => {
      spy.counts.reset += 1;
    },
  } as unknown as ISandboxManager;
  (globalThis as unknown as Record<symbol, unknown>)[FACTORY_KEY] = () => manager;
  return spy;
}

function sharedManagerSpy(): {
  manager: ISandboxManager;
  counts: { cleanup: number; wrap: number };
} {
  const counts = { cleanup: 0, wrap: 0 };
  const manager = {
    getConfig: () => undefined,
    getSocksProxyPort: () => undefined,
    cleanupAfterCommand: () => {
      counts.cleanup += 1;
    },
    wrapWithSandbox: async (command: string) => {
      counts.wrap += 1;
      return command;
    },
  } as unknown as ISandboxManager;
  return { manager, counts };
}

function autoOptions(
  createApproval: AutoOptions["createApproval"] = () => async () => true,
): AutoOptions {
  return {
    runtimeConfig: { network: {}, filesystem: { disabled: true } } as SandboxRuntimeConfig,
    createApproval,
  };
}

async function waitFor<T>(get: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = get();
    if (value !== undefined) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("timed out waiting for the auto manager to initialize");
}

test("auto initialization failure leaves the shared manager's cleanup untouched", async (t) => {
  const cwd = tempCwd(t);
  const dedicated = installFakeManager(async () => {
    throw new Error("init failed");
  });
  const shared = sharedManagerSpy();

  await assert.rejects(
    createSandboxedBashOps(shared.manager, undefined, false, autoOptions()).exec("true", cwd, {
      onData: () => {},
    }),
    /Sandbox network auto initialization failed: init failed/,
  );

  assert.equal(dedicated.counts.initialize, 1);
  assert.ok(dedicated.counts.reset >= 1, "the failed dedicated session must be torn down");
  assert.equal(
    dedicated.counts.cleanup,
    0,
    "a dedicated manager that never wrapped must not clean up per-command state",
  );
  assert.equal(shared.counts.wrap, 0);
  assert.equal(
    shared.counts.cleanup,
    0,
    "the shared manager never wrapped this command, so its cleanup must not run",
  );
});

test("malformed network.disabled values cannot turn auto review into unisolated network access", () => {
  for (const invalid of ["true", "false", 1, {}, []] as unknown[]) {
    const layers = [
      {
        global: { network: { auto: true, disabled: invalid as boolean } },
        project: {},
      },
      {
        global: { network: { auto: true } },
        project: { network: { disabled: invalid as boolean } },
      },
    ];

    for (const { global, project } of layers) {
      const merged = mergeConfigLayers(DEFAULT_CONFIG, global, project);
      assert.equal(merged.network?.auto, true);
      assert.ok(
        !merged.network?.disabled,
        `disabled=${JSON.stringify(invalid)} must not disable network sandboxing`,
      );

      const runtime = buildRuntimeConfig(merged);
      assert.notEqual(runtime.network, undefined);
      assert.ok(
        Array.isArray(runtime.network?.allowedDomains),
        `disabled=${JSON.stringify(invalid)} must not omit allowedDomains, or auto review is bypassed`,
      );
    }
  }

  // Normalizing malformed values must not break the intentional opt-out.
  const disabled = mergeConfigLayers(
    DEFAULT_CONFIG,
    { network: { auto: true, disabled: true } },
    {},
  );
  assert.equal(disabled.network?.disabled, true);
  assert.equal(buildRuntimeConfig(disabled).network?.allowedDomains, undefined);
});

test("a pending review is aborted when the command times out", { timeout: 5000 }, async (t) => {
  const cwd = tempCwd(t);
  const dedicated = installFakeManager();
  let reviewSignal: AbortSignal | undefined;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const running = createSandboxedBashOps(
    sharedManagerSpy().manager,
    undefined,
    false,
    autoOptions((_command, signal) => {
      reviewSignal = signal;
      return async () => {
        markStarted?.();
        return await new Promise<boolean>((resolve) => {
          signal?.addEventListener("abort", () => resolve(false), { once: true });
        });
      };
    }),
  ).exec("sleep 5", cwd, { onData: () => {}, timeout: 0.2 });

  const approve = await waitFor(() => dedicated.approval);
  const review = approve({ host: "docs.example.org", port: 443 });
  await started;

  await assert.rejects(running, new Error("timeout:0.2"));
  assert.equal(reviewSignal?.aborted, true, "timeout must cancel a review still in flight");
  assert.equal(await review, false, "the cancelled review must not produce an approval");
});

test("a pending review is aborted when the command exits", { timeout: 5000 }, async (t) => {
  const cwd = tempCwd(t);
  const dedicated = installFakeManager();
  const releasePath = join(cwd, "release");
  const command = `while [ ! -f ${shellQuote(releasePath)} ]; do sleep 0.01; done`;
  let reviewSignal: AbortSignal | undefined;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const running = createSandboxedBashOps(
    sharedManagerSpy().manager,
    undefined,
    false,
    autoOptions((_command, signal) => {
      reviewSignal = signal;
      return async () => {
        markStarted?.();
        return await new Promise<boolean>((resolve) => {
          signal?.addEventListener("abort", () => resolve(false), { once: true });
        });
      };
    }),
  ).exec(command, cwd, { onData: () => {} });

  const approve = await waitFor(() => dedicated.approval);
  const review = approve({ host: "docs.example.org", port: 443 });
  await started;

  writeFileSync(releasePath, "");
  assert.deepEqual(await running, { exitCode: 0 });
  assert.equal(reviewSignal?.aborted, true, "command exit must cancel a review still in flight");
  assert.equal(await review, false, "the cancelled review must not produce an approval");
});
