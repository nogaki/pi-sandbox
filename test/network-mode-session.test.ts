import type { ISandboxManager, NetworkHostPattern } from "@carderne/sandbox-runtime";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

// The auto path refuses anything but Linux and Ubuntu 26.04. Pin the platform
// and serve a fake release so these tests exercise the mode/session logic on
// any host.
const originalPlatform = process.platform;
Object.defineProperty(process, "platform", { value: "linux", configurable: true });
after(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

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

const FACTORY_KEY = Symbol.for("pi-sandbox.test.mode-session-factory");
const runtimeEntry = import.meta.resolve("@carderne/sandbox-runtime");

// Replace only createSandboxManager so the extension runs its real command,
// tool, and auto-review wiring without starting bubblewrap or sandbox-exec.
const fakeRuntimeSource = `
const factoryKey = Symbol.for("pi-sandbox.test.mode-session-factory");
export * from ${JSON.stringify(runtimeEntry)};
export function createSandboxManager() {
  const factory = globalThis[factoryKey];
  if (typeof factory !== "function") throw new Error("no fake mode-session manager installed");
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

type Approval = (destination: NetworkHostPattern) => Promise<boolean>;
type WrapHook = (approve: Approval) => Promise<void>;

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

type Handler = (event: any, ctx: ExtensionContext) => any;

interface CompleteResponse {
  stopReason: string;
  content: { type: string; text: string }[];
}

const ALLOWED_REVIEW: CompleteResponse = {
  stopReason: "stop",
  content: [{ type: "text", text: '{"allow":true,"reason":"Needed by the command"}' }],
};

async function fixture(t: TestContext, options: { approvalMode?: "ask" | "auto" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-mode-session-")));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "sandbox.json"),
    JSON.stringify({
      enabled: true,
      network: {
        approvalMode: options.approvalMode ?? "ask",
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

  const handlers = new Map<string, Handler>();
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  const notifications: { message: string; level: string }[] = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
    registerFlag() {},
    registerShortcut() {},
    registerCommand: (
      name: string,
      command: { handler: (args: string, ctx: ExtensionContext) => unknown },
    ) => commands.set(name, command),
    getFlag: () => false,
    appendEntry() {},
    events: { emit() {} },
  } as unknown as ExtensionAPI;

  const model = { provider: "deepseek", id: "deepseek-reviewer", name: "DeepSeek Reviewer" };
  let reviews = 0;
  let completeImpl: () => Promise<CompleteResponse> = async () => ALLOWED_REVIEW;
  let lastReviewSignal: AbortSignal | undefined;
  const ctx = {
    cwd: root,
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: SessionManager.inMemory(root),
    model,
    modelRegistry: {
      getAvailable: () => [model],
      complete: async (
        _model: unknown,
        _messages: unknown,
        completeOptions?: { signal?: AbortSignal },
      ) => {
        reviews += 1;
        lastReviewSignal = completeOptions?.signal;
        return completeImpl();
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
    notifications,
    reviews: () => reviews,
    lastReviewSignal: () => lastReviewSignal,
    setComplete(impl: () => Promise<CompleteResponse>) {
      completeImpl = impl;
    },
    setWrapHook(hook: WrapHook | undefined) {
      wrapHook = hook;
    },
    call(name: string, event: unknown = {}) {
      const handler = handlers.get(name);
      assert.ok(handler, `the ${name} handler must be registered`);
      return handler(event, ctx);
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
    async command(args: string) {
      const command = commands.get("sandbox");
      assert.ok(command, "the /sandbox command must be registered");
      await command.handler(args, ctx);
    },
  };
}

test("/sandbox status reports the effective mode and this session's review usage", async (t) => {
  const f = await fixture(t, { approvalMode: "auto" });
  f.setWrapHook(async (approve) => {
    assert.equal(await approve({ host: "docs.example.org", port: 443 }), true);
    assert.equal(await approve({ host: "api.example.org", port: 443 }), true);
  });

  await f.run("true");
  assert.equal(f.reviews(), 2);

  await f.command("network ask");
  f.notifications.length = 0;
  await f.command("status");

  const messages = f.notifications.map((entry) => entry.message).join("\n");
  assert.match(messages, /\bask\b/i, `status must show the effective mode, got: ${messages}`);
  assert.match(
    messages,
    /\breviewed\b[^\n]*\b2\b/i,
    `status must show 2 reviews, got: ${messages}`,
  );
  assert.match(messages, /\ballowed\b[^\n]*\b2\b/i, `status must show 2 allowed, got: ${messages}`);
  assert.match(messages, /\bdenied\b[^\n]*\b0\b/i, `status must show 0 denied, got: ${messages}`);
});

test("switching to ask stops reusing earlier auto decisions and sending new reviews", async (t) => {
  const f = await fixture(t, { approvalMode: "auto" });
  let markFirstApproved: (() => void) | undefined;
  const firstApproved = new Promise<void>((resolve) => {
    markFirstApproved = resolve;
  });
  let continueCommand: (() => void) | undefined;
  const continueAfterSwitch = new Promise<void>((resolve) => {
    continueCommand = resolve;
  });
  const results: boolean[] = [];
  f.setWrapHook(async (approve) => {
    results.push(await approve({ host: "first.example.org", port: 443 }));
    markFirstApproved?.();
    await continueAfterSwitch;
    results.push(await approve({ host: "first.example.org", port: 443 }));
    results.push(await approve({ host: "second.example.org", port: 443 }));
  });

  const running = f.run("true");
  await firstApproved;
  assert.equal(f.reviews(), 1);

  await f.command("network ask");
  continueCommand?.();
  await running;

  assert.deepEqual(
    results,
    [true, false, false],
    "a decision made under auto must not survive the switch to ask",
  );
  assert.equal(f.reviews(), 1, "ask mode must not send another review after the switch");
});

test("a review already in flight when the mode switches to ask is not honored", async (t) => {
  const f = await fixture(t, { approvalMode: "auto" });
  let markReviewStarted: (() => void) | undefined;
  const reviewStarted = new Promise<void>((resolve) => {
    markReviewStarted = resolve;
  });
  let releaseReview: (() => void) | undefined;
  f.setComplete(() => {
    markReviewStarted?.();
    return new Promise<CompleteResponse>((resolve) => {
      releaseReview = () => resolve(ALLOWED_REVIEW);
    });
  });
  let result: boolean | undefined;
  f.setWrapHook(async (approve) => {
    result = await approve({ host: "docs.example.org", port: 443 });
  });

  const running = f.run("true");
  await reviewStarted;
  await f.command("network ask");
  releaseReview?.();
  await running;

  assert.equal(
    result,
    false,
    "a verdict that arrives after switching to ask must not approve egress",
  );
  assert.equal(f.reviews(), 1);
});

test("a cancelled session switch keeps the session approval mode override", async (t) => {
  const f = await fixture(t, { approvalMode: "auto" });
  let approvals = 0;
  f.setWrapHook(async (approve) => {
    approvals += 1;
    await approve({ host: "docs.example.org", port: 443 });
  });
  await f.command("network ask");

  // The switch can still be cancelled by another handler after this one returns.
  await f.call("session_before_switch", {
    reason: "resume",
    targetSessionFile: join(tmpdir(), "other-session.jsonl"),
  });

  await f.run("true");
  assert.equal(approvals, 0, "ask mode must not ask for an auto review");
  assert.equal(
    f.reviews(),
    0,
    "a session switch that never completed must not drop the ask override",
  );
});
