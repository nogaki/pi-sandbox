import type { ISandboxManager, NetworkHostPattern } from "@carderne/sandbox-runtime";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

// Auto review is Linux and Ubuntu 26.04 only. Pin the platform and serve a fake
// release so this file exercises the review wiring on any host.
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

const FACTORY_KEY = Symbol.for("pi-sandbox.test.model-usage-factory");
const runtimeEntry = import.meta.resolve("@carderne/sandbox-runtime");

// Replace only createSandboxManager so the extension runs its real command,
// tool, review, and audit wiring without starting bubblewrap or sandbox-exec.
const fakeRuntimeSource = `
const factoryKey = Symbol.for("pi-sandbox.test.model-usage-factory");
export * from ${JSON.stringify(runtimeEntry)};
export function createSandboxManager() {
  const factory = globalThis[factoryKey];
  if (typeof factory !== "function") throw new Error("no fake model-usage manager installed");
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

/** Same provider/id/name shape as the fixtures in the existing network tests. */
interface Model {
  provider: string;
  id: string;
  name: string;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

interface CompleteResponse {
  stopReason: string;
  content: { type: string; text: string }[];
  usage: Usage;
}

type Approval = (destination: NetworkHostPattern) => Promise<boolean>;
type WrapHook = (approve: Approval) => Promise<void>;
type CompleteImpl = (call: number, options?: { signal?: AbortSignal }) => Promise<CompleteResponse>;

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

function reviewResponse(
  allow: boolean,
  usage: { input: number; output: number; totalTokens: number; cost: number },
): CompleteResponse {
  return {
    stopReason: "stop",
    content: [
      {
        type: "text",
        text: JSON.stringify({
          allow,
          reason: allow ? "Needed by the command" : "Not requested by the command",
        }),
      },
    ],
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: usage.totalTokens,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: usage.cost,
      },
    },
  };
}

const ALLOWED_REVIEW = reviewResponse(true, {
  input: 0,
  output: 0,
  totalTokens: 0,
  cost: 0,
});

async function fixture(
  t: TestContext,
  options: {
    approvalMode?: "ask" | "auto";
    currentModel?: Model;
    availableModels?: Model[];
    enableAccessRequestTool?: boolean;
  } = {},
) {
  const currentModel = options.currentModel ?? {
    provider: "deepseek",
    id: "deepseek-reviewer",
    name: "DeepSeek Reviewer",
  };
  const availableModels = options.availableModels ?? [currentModel];

  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-model-usage-")));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "sandbox.json"),
    JSON.stringify({
      enabled: true,
      enableAccessRequestTool: options.enableAccessRequestTool === true,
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

  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  const notifications: { message: string; level: string }[] = [];
  const appendEntries: { type: string; data: unknown }[] = [];
  const reviewCalls: { model: Model; options?: { signal?: AbortSignal } }[] = [];
  let completeImpl: CompleteImpl = async () => ALLOWED_REVIEW;

  const api = {
    on: (name: string, handler: (event: any, ctx: ExtensionContext) => any) =>
      handlers.set(name, handler),
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
    registerFlag() {},
    registerShortcut() {},
    registerCommand: (
      name: string,
      command: { handler: (args: string, ctx: ExtensionContext) => unknown },
    ) => commands.set(name, command),
    getFlag: () => false,
    appendEntry: (type: string, data: unknown) => {
      appendEntries.push({ type, data });
    },
    events: { emit() {} },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: root,
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: SessionManager.inMemory(root),
    model: currentModel,
    modelRegistry: {
      getAvailable: () => availableModels,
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
    notifications,
    appendEntries,
    reviewCalls: () => reviewCalls,
    setComplete(impl: CompleteImpl) {
      completeImpl = impl;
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
    async tool(name: string) {
      const tool = tools.get(name);
      assert.ok(tool, `the ${name} tool must be registered`);
      return tool.execute("test", {}, undefined, undefined, ctx as never);
    },
    async command(args: string) {
      const command = commands.get("sandbox");
      assert.ok(command, "the /sandbox command must be registered");
      await command.handler(args, ctx);
    },
  };
}

test("auto review sends only to the current provider/model, never a name match", async (t) => {
  const current: Model = {
    provider: "deepseek",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
  };
  const sameIdOtherProvider: Model = {
    provider: "mirror",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash (mirror)",
  };
  const sameProviderOtherId: Model = {
    provider: "deepseek",
    id: "deepseek-v4.1-flash-preview",
    name: "DeepSeek V4.1 Flash Preview",
  };

  const f = await fixture(t, {
    approvalMode: "auto",
    currentModel: current,
    availableModels: [sameIdOtherProvider, sameProviderOtherId, current],
  });
  f.setWrapHook(async (approve) => {
    assert.equal(await approve({ host: "docs.example.org", port: 443 }), true);
  });

  await f.run("true");

  assert.equal(f.reviewCalls().length, 1, "the command must be reviewed once");
  const sent = f.reviewCalls()[0]!.model;
  assert.deepEqual(
    { provider: sent.provider, id: sent.id },
    { provider: current.provider, id: current.id },
    "the command must go to the exact current provider/model, not a model whose name matches a hint",
  );
});

test("a review send attempt is audited with the actual provider/model even when interrupted", async (t) => {
  const current: Model = {
    provider: "deepseek",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
  };
  const sameIdOtherProvider: Model = {
    provider: "mirror",
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash (mirror)",
  };

  const f = await fixture(t, {
    approvalMode: "auto",
    currentModel: current,
    availableModels: [sameIdOtherProvider, current],
  });

  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  f.setComplete((_call, completeOptions) => {
    markStarted?.();
    return new Promise<CompleteResponse>((_resolve, reject) => {
      const signal = completeOptions?.signal;
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });

  let reviewResult: boolean | undefined;
  f.setWrapHook(async (approve) => {
    reviewResult = await approve({ host: "docs.example.org", port: 443 });
  });

  const attemptEntry = () =>
    f.appendEntries.find((entry) => {
      const data = entry.data as { host?: unknown; port?: unknown } | undefined;
      return data?.host === "docs.example.org" && data.port === 443;
    });

  const running = f.run("true");
  try {
    await started;
    const attempt = attemptEntry();
    assert.ok(
      attempt,
      "the review send attempt must be audited when the request starts, before a verdict",
    );
    const sent = f.reviewCalls()[0]!.model;
    const data = attempt.data as { provider?: unknown; model?: unknown };
    assert.equal(
      data.provider,
      sent.provider,
      "the audit must record the provider that actually received the command",
    );
    assert.equal(
      data.model,
      sent.id,
      "the audit must record the model that actually received the command",
    );
  } finally {
    await f.command("network ask");
    await running;
  }

  assert.equal(reviewResult, false, "an interrupted review must not approve egress");
  assert.ok(attemptEntry(), "interrupting the review must not erase the send-attempt audit entry");
});

test("/sandbox status aggregates tokens and cost returned by allowed and denied reviews", async (t) => {
  const f = await fixture(t, {
    approvalMode: "auto",
    enableAccessRequestTool: true,
  });

  const hosts = ["docs.example.org", "api.example.org"];
  let reviewIndex = 0;
  f.setWrapHook(async (approve) => {
    await approve({ host: hosts[reviewIndex++] ?? "other.example.org", port: 443 });
  });
  f.setComplete(async (call) =>
    call === 1
      ? reviewResponse(true, { input: 600, output: 400, totalTokens: 1000, cost: 0.01 })
      : reviewResponse(false, { input: 200, output: 34, totalTokens: 234, cost: 0.0467 }),
  );

  await f.run("true");
  await f.run("true");
  assert.equal(f.reviewCalls().length, 2, "both commands must be reviewed");

  f.notifications.length = 0;
  await f.command("status");
  const message = f.notifications.map((entry) => entry.message).join("\n");
  assert.match(
    message,
    /tokens?[^\n]*1,?234/i,
    `status must aggregate the tokens returned by every review, got: ${message}`,
  );
  assert.match(
    message,
    /cost[^\n]*0\.0567/i,
    `status must aggregate the cost returned by every review, got: ${message}`,
  );

  const statusTool = await f.tool("sandbox_status");
  const structured = [
    statusTool.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n"),
    JSON.stringify(statusTool.details),
  ].join("\n");
  assert.match(
    structured,
    /1,?234/,
    `sandbox_status must expose the aggregated tokens, got: ${structured}`,
  );
  assert.match(
    structured,
    /0\.0567/,
    `sandbox_status must expose the aggregated cost, got: ${structured}`,
  );
});
