import type { ISandboxManager, NetworkHostPattern } from "@carderne/sandbox-runtime";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

// Auto review is Linux and Ubuntu 26.04 only. Pin the platform and serve a fake
// release so these tests run the same way on any host.
const originalPlatform = process.platform;
Object.defineProperty(process, "platform", { value: "linux", configurable: true });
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
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

const FACTORY_KEY = Symbol.for("pi-sandbox.test.approval-mode-factory");
const runtimeEntry = import.meta.resolve("@carderne/sandbox-runtime");

// Replace only createSandboxManager so the extension can run its real command,
// tool, and review wiring without starting sandbox-exec or bubblewrap.
const fakeRuntimeSource = `
const factoryKey = Symbol.for("pi-sandbox.test.approval-mode-factory");
export * from ${JSON.stringify(runtimeEntry)};
export function createSandboxManager() {
  const factory = globalThis[factoryKey];
  if (typeof factory !== "function") throw new Error("no fake approval-mode manager installed");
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

interface ManagerState {
  initialize: number;
  wrap: number;
  cleanup: number;
  reset: number;
  approvals: Approval[];
}

function installFactory(states: ManagerState[]): void {
  (globalThis as unknown as Record<symbol, unknown>)[FACTORY_KEY] = () => {
    const state: ManagerState = { initialize: 0, wrap: 0, cleanup: 0, reset: 0, approvals: [] };
    states.push(state);
    return {
      initialize: async (_config: unknown, approval?: Approval) => {
        state.initialize += 1;
        if (approval) state.approvals.push(approval);
      },
      getConfig: () => ({ network: {}, filesystem: { disabled: true } }),
      getSocksProxyPort: () => undefined,
      checkDependencies: () => ({ errors: [], warnings: [] }),
      wrapWithSandbox: async (command: string) => {
        state.wrap += 1;
        const approval = state.approvals.at(-1);
        if (approval) {
          // Simulate one unmatched destination per command execution.
          const allowed = await approval({ host: "docs.example.org", port: 443 });
          if (!allowed) throw new Error("network review denied");
        }
        return command;
      },
      cleanupAfterCommand: () => {
        state.cleanup += 1;
      },
      reset: async () => {
        state.reset += 1;
      },
    } as unknown as ISandboxManager;
  };
}

type Handler = (event: any, ctx: ExtensionContext) => any;

async function fixture(t: TestContext, options: { approvalMode?: "ask" | "auto" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-approval-mode-")));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const configPath = join(agentDir, "sandbox.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      enabled: true,
      network: {
        approvalMode: options.approvalMode ?? "ask",
        allowedDomains: [],
        deniedDomains: [],
      },
    }),
  );

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const savedProxy = PROXY_ENV_VARS.map((name) => [name, process.env[name]] as const);
  for (const name of PROXY_ENV_VARS) delete process.env[name];

  const states: ManagerState[] = [];
  installFactory(states);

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
  const ctx = {
    cwd: root,
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: SessionManager.inMemory(root),
    model,
    modelRegistry: {
      getAvailable: () => [model],
      complete: async () => {
        reviews += 1;
        return {
          stopReason: "stop",
          content: [{ type: "text", text: '{"allow":true,"reason":"Needed by the command"}' }],
        };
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
    configPath,
    notifications,
    reviews: () => reviews,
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

test("the same command is reviewed again after it is executed again", async (t) => {
  const f = await fixture(t);

  await f.run("true");
  assert.equal(f.reviews(), 0, "the default ask mode must not start an automatic review");

  await f.command("network auto");
  await f.run("true");
  await f.run("true");

  assert.equal(
    f.reviews(),
    2,
    "re-executing the same command must not reuse the previous review decision",
  );

  const written = JSON.parse(readFileSync(f.configPath, "utf8")) as {
    network?: { approvalMode?: string };
  };
  assert.equal(
    written.network?.approvalMode,
    "ask",
    "a session switch must not rewrite the global approval mode",
  );
});

test("a session can switch from the global auto default back to ask", async (t) => {
  const f = await fixture(t, { approvalMode: "auto" });

  await f.run("true");
  assert.equal(f.reviews(), 1, "the global auto default must review an unmatched destination");

  await f.command("network ask");
  await f.run("true");
  assert.equal(f.reviews(), 1, "ask mode must not start a model review");

  await f.command("network auto");
  await f.run("true");
  assert.equal(
    f.reviews(),
    2,
    "switching back to auto must review the same command again instead of reusing a grant",
  );
});

test("an unknown network mode prints usage and keeps the active mode", async (t) => {
  const f = await fixture(t, { approvalMode: "auto" });

  f.notifications.length = 0;
  await f.command("network maybe");

  const messages = f.notifications.map((entry) => entry.message).join("\n");
  assert.match(
    messages,
    /\/sandbox network[^\n]*(auto[^\n]*ask|ask[^\n]*auto)/,
    `expected /sandbox network usage, got: ${messages}`,
  );

  await f.run("true");
  assert.equal(f.reviews(), 1, "an invalid mode must not change the active approval mode");
});
