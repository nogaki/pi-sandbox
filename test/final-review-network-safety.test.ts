/**
 * Final-review regressions for automatic network review:
 * - a provider that ignores the abort signal must not approve after the deadline,
 * - the deadline must end the review even when the provider never settles,
 * - a failed audit entry must prevent sending the command to the provider.
 *
 * Auto review is Ubuntu 26.04 only and would start bubblewrap; fake the OS gate
 * and the sandbox manager so these tests run on any host without a sandbox.
 */
import type { ISandboxManager, NetworkHostPattern } from "@carderne/sandbox-runtime";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const originalPlatform = process.platform;
Object.defineProperty(process, "platform", { value: "linux", configurable: true });
after(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

// Serve a fake release so the Ubuntu 26.04 gate passes on any host.
const require = createRequire(import.meta.url);
const realFs = require("node:fs") as typeof import("node:fs");
const originalReadFileSync = realFs.readFileSync;
realFs.readFileSync = ((path: unknown, options?: unknown) => {
  if (path === "/etc/os-release") return 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="26.04"\n';
  return originalReadFileSync(path as Parameters<typeof realFs.readFileSync>[0], options as never);
}) as typeof realFs.readFileSync;
syncBuiltinESMExports();
after(() => {
  realFs.readFileSync = originalReadFileSync;
  syncBuiltinESMExports();
});

const FACTORY_KEY = Symbol.for("pi-sandbox.test.final-review-factory");
const runtimeEntry = import.meta.resolve("@carderne/sandbox-runtime");

// Replace only createSandboxManager so the extension runs its real review and
// audit wiring without starting bubblewrap or sandbox-exec.
const fakeRuntimeSource = `
const factoryKey = Symbol.for("pi-sandbox.test.final-review-factory");
export * from ${JSON.stringify(runtimeEntry)};
export function createSandboxManager() {
  const factory = globalThis[factoryKey];
  if (typeof factory !== "function") throw new Error("no fake final-review manager installed");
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

const extension = (await import("../src/extension.ts")).default;

const PROXY_ENV_VARS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

interface Model {
  provider: string;
  id: string;
  name: string;
}

interface CompleteResponse {
  stopReason: string;
  content: { type: string; text: string }[];
}

type Approval = (destination: NetworkHostPattern) => Promise<boolean>;
type WrapHook = (approve: Approval) => Promise<void>;
type CompleteImpl = (call: number, options?: { signal?: AbortSignal }) => Promise<CompleteResponse>;
type AppendEntry = (type: string, data: unknown) => void;

interface ManagerState {
  approvals: Approval[];
}

function installFactory(states: ManagerState[], getWrapHook: () => WrapHook | undefined): void {
  (globalThis as unknown as Record<symbol, unknown>)[FACTORY_KEY] = () => {
    const state: ManagerState = { approvals: [] };
    states.push(state);
    return {
      initialize: async (_config: unknown, approval?: Approval) => {
        if (approval) state.approvals.push(approval);
      },
      getConfig: () => ({ network: {}, filesystem: { disabled: true } }),
      getSocksProxyPort: () => undefined,
      checkDependencies: () => ({ errors: [], warnings: [] }),
      wrapWithSandbox: async (command: string) => {
        const approval = state.approvals.at(-1);
        const hook = getWrapHook();
        if (approval && hook) await hook(approval);
        return command;
      },
      cleanupAfterCommand: () => {},
      reset: async () => {},
    } as unknown as ISandboxManager;
  };
}

const ALLOWED_REVIEW: CompleteResponse = {
  stopReason: "stop",
  content: [{ type: "text", text: '{"allow":true,"reason":"Needed by the command"}' }],
};

/** Advance the wall and monotonic clocks without waiting for real time. */
function installFakeClocks(t: TestContext): { advance(milliseconds: number): void } {
  const originalPerformanceNow = performance.now.bind(performance);
  const originalDateNow = Date.now;
  let offsetMs = 0;
  performance.now = () => originalPerformanceNow() + offsetMs;
  Date.now = () => originalDateNow() + offsetMs;
  t.after(() => {
    performance.now = originalPerformanceNow;
    Date.now = originalDateNow;
  });
  return {
    advance(milliseconds: number) {
      offsetMs += milliseconds;
    },
  };
}

function shortenReviewDeadline(t: TestContext): void {
  const original = AbortSignal.timeout;
  (AbortSignal as unknown as { timeout: (milliseconds: number) => AbortSignal }).timeout = () =>
    original.call(AbortSignal, 10);
  t.after(() => {
    (AbortSignal as unknown as { timeout: typeof original }).timeout = original;
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error("timed out waiting for the review deadline");
}

async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-final-review-")));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "sandbox.json"),
    JSON.stringify({
      enabled: true,
      network: {
        approvalMode: "auto",
        allowedDomains: [],
        deniedDomains: [],
        allowUnauthenticatedSocksProxy: false,
        allowAllUnixSockets: false,
      },
    }),
  );

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const savedProxy = PROXY_ENV_VARS.map((name) => [name, process.env[name]] as const);
  for (const name of PROXY_ENV_VARS) delete process.env[name];

  const states: ManagerState[] = [];
  let wrapHook: WrapHook | undefined;
  installFactory(states, () => wrapHook);

  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const notifications: { message: string; level: string }[] = [];
  const appendEntries: { type: string; data: unknown }[] = [];
  const reviewCalls: { model: Model; options?: { signal?: AbortSignal } }[] = [];
  let completeImpl: CompleteImpl = async () => ALLOWED_REVIEW;
  let appendEntryImpl: AppendEntry = (type, data) => appendEntries.push({ type, data });

  const api = {
    on: (name: string, handler: (event: any, ctx: ExtensionContext) => any) =>
      handlers.set(name, handler),
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
    registerFlag() {},
    registerShortcut() {},
    registerCommand() {},
    getFlag: () => false,
    appendEntry: (type: string, data: unknown) => appendEntryImpl(type, data),
    events: { emit() {} },
  } as unknown as ExtensionAPI;

  const currentModel: Model = {
    provider: "deepseek",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
  };
  const ctx = {
    cwd: root,
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: SessionManager.inMemory(root),
    model: currentModel,
    modelRegistry: {
      getAvailable: () => [currentModel],
      complete: async (
        model: Model,
        _context: unknown,
        completeOptions?: { signal?: AbortSignal },
      ) => {
        reviewCalls.push({ model, options: completeOptions });
        return completeImpl(reviewCalls.length, completeOptions);
      },
    },
    ui: {
      notify: (message: string, level = "info") => notifications.push({ message, level }),
      setStatus() {},
      theme: { fg: (_color: string, text: string) => text },
      confirm: async () => true,
      select: async () => undefined,
    },
  } as unknown as ExtensionContext;

  extension(api);
  await handlers.get("session_start")!({ reason: "startup" }, ctx);
  assert.equal(
    notifications.filter((entry) => entry.level === "error").length,
    0,
    notifications.map((entry) => entry.message).join("\n"),
  );

  t.after(async () => {
    await handlers.get("session_shutdown")!({}, ctx);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    for (const [name, value] of savedProxy) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  return {
    appendEntries,
    reviewCalls: () => reviewCalls,
    setComplete(impl: CompleteImpl) {
      completeImpl = impl;
    },
    setAppendEntry(impl: AppendEntry) {
      appendEntryImpl = impl;
    },
    setWrapHook(hook: WrapHook | undefined) {
      wrapHook = hook;
    },
    async run(command: string) {
      const result = await tools
        .get("bash")!
        .execute("test", { command }, undefined, undefined, ctx as never);
      const text = result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      assert.equal(result.isError, undefined, text);
      assert.equal(
        (result.structuredContent as { exit_code?: number } | undefined)?.exit_code,
        0,
        text,
      );
    },
  };
}

test(
  "a provider that ignores abort cannot approve egress after the review deadline",
  { timeout: 5000 },
  async (t) => {
    shortenReviewDeadline(t);
    const f = await fixture(t);

    let releaseVerdict: () => void = () => {};
    f.setComplete(
      () =>
        new Promise<CompleteResponse>((resolve) => {
          // Deliberately ignore the abort signal, like a provider that only
          // answers when its own request finishes.
          releaseVerdict = () => resolve(ALLOWED_REVIEW);
        }),
    );

    let result: boolean | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    f.setWrapHook(async (approve) => {
      const decision = approve({ host: "docs.example.org", port: 443 });
      markStarted?.();
      result = await decision;
    });

    const running = f.run("true");
    await started;
    await waitFor(() => f.reviewCalls()[0]?.options?.signal?.aborted === true);
    // The deadline has passed; a verdict arriving now must not grant egress.
    releaseVerdict();
    await running;

    assert.equal(
      result,
      false,
      "a late allow from a provider that ignored abort must be rejected, not applied",
    );
  },
);

test(
  "a verdict after the monotonic deadline is rejected even when the timeout timer has not fired",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    const clock = installFakeClocks(t);

    // Simulate a throttled timer: the deadline signal exists but has not
    // aborted yet, so only the elapsed monotonic time can reject the verdict.
    const originalTimeout = AbortSignal.timeout;
    const never = new AbortController().signal;
    let reviewTimeoutMs = 0;
    (AbortSignal as unknown as { timeout: (milliseconds: number) => AbortSignal }).timeout = (
      milliseconds: number,
    ) => {
      reviewTimeoutMs = milliseconds;
      return never;
    };
    t.after(() => {
      (AbortSignal as unknown as { timeout: typeof originalTimeout }).timeout = originalTimeout;
    });

    f.setComplete(async () => {
      assert.ok(reviewTimeoutMs > 0, "the review must install its deadline timer");
      // The provider answers after the deadline by the monotonic clock, but
      // before the (never-fired) timeout callback runs.
      clock.advance(reviewTimeoutMs + 1);
      return ALLOWED_REVIEW;
    });

    let result: boolean | undefined;
    f.setWrapHook(async (approve) => {
      result = await approve({ host: "docs.example.org", port: 443 });
    });

    await f.run("true");

    assert.equal(
      result,
      false,
      "an allow that arrives after the monotonic deadline must be rejected even when the timer has not fired",
    );
  },
);

test(
  "the review deadline ends the review even when the provider never settles",
  { timeout: 5000 },
  async (t) => {
    shortenReviewDeadline(t);
    const f = await fixture(t);

    // Ignore abort and never answer: only the deadline can end the review.
    f.setComplete(() => new Promise<CompleteResponse>(() => {}));

    let decision: Promise<boolean> | undefined;
    f.setWrapHook(async (approve) => {
      decision = approve({ host: "docs.example.org", port: 443 });
    });

    await f.run("true");
    assert.ok(decision, "the command must ask for a review");

    const outcome = await Promise.race([
      decision.then((allowed) => allowed as boolean | "pending"),
      delay(500).then(() => "pending" as const),
    ]);
    assert.equal(
      outcome,
      false,
      "the deadline must cut off a provider that ignores abort instead of waiting forever",
    );
  },
);

test(
  "a failed review audit entry prevents sending the command to the provider",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    f.setAppendEntry(() => {
      throw new Error("audit unavailable");
    });
    f.setComplete(async () => ALLOWED_REVIEW);

    let result: boolean | undefined;
    f.setWrapHook(async (approve) => {
      result = await approve({ host: "docs.example.org", port: 443 });
    });

    await f.run("true");

    assert.equal(
      f.reviewCalls().length,
      0,
      "the command must not be sent externally when its send attempt cannot be audited",
    );
    assert.equal(result, false, "an unaudited review must fail closed instead of approving egress");
  },
);
