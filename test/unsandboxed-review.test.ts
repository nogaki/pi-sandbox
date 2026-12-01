import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  type ExtensionAPI,
  type ExtensionContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

const FACTORY_KEY = Symbol.for("pi-sandbox.test.unsandboxed-review-factory");
const runtimeEntry = import.meta.resolve("@carderne/sandbox-runtime");

// Replace only createSandboxManager so the extension runs its real approval
// wiring without starting bubblewrap. Every other runtime export is unchanged.
const fakeRuntimeSource = `
const factoryKey = Symbol.for("pi-sandbox.test.unsandboxed-review-factory");
export * from ${JSON.stringify(runtimeEntry)};
export function createSandboxManager() {
  const factory = globalThis[factoryKey];
  if (typeof factory !== "function") {
    throw new Error("no fake unsandboxed review manager installed");
  }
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

const UNSANDBOXED = "dangerouslyDisableSandbox";
const APPROVAL_ID = "unsandboxedApprovalId";
const TIMEOUT = 5;

interface ManagerState {
  initialize: number;
  reset: number;
  resetGate?: Promise<void>;
  releaseReset?: () => void;
}

interface DialogCall {
  title: string;
  options: string[];
  signal?: AbortSignal;
}

type SelectHandler = (call: DialogCall) => string | undefined | Promise<string | undefined>;

function installManager(): ManagerState {
  const state: ManagerState = { initialize: 0, reset: 0 };
  (globalThis as unknown as Record<symbol, unknown>)[FACTORY_KEY] = () => ({
    initialize: async () => {
      state.initialize += 1;
    },
    updateConfig: () => {},
    getConfig: () => ({ network: {}, filesystem: { disabled: true } }),
    checkDependencies: () => ({ errors: [], warnings: [] }),
    reset: async () => {
      state.reset += 1;
      await state.resetGate;
    },
  });
  return state;
}

/** Return the pending record from the queue, then approve it on the detail page. */
const approveInQueue: SelectHandler = (call) => {
  const approve = call.options.find((option) => /^approve/i.test(option));
  if (approve) return approve;
  return call.options.find((option) => option.includes("pending")) ?? call.options[0];
};

async function until(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await setImmediate();
  }
  assert.fail(message);
}

async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-unsandboxed-review-")));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "sandbox.json"),
    JSON.stringify({
      enabled: true,
      allowUnsandboxed: true,
      network: { allowedDomains: ["allowed.example"], deniedDomains: [] },
      filesystem: { denyRead: [], allowRead: [], allowWrite: [root], denyWrite: [] },
    }),
  );
  const settingsPath = join(agentDir, "settings.json");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const manager = installManager();

  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => unknown }>();
  const selectCalls: DialogCall[] = [];
  const confirmCalls: { title: string; body: string; signal?: AbortSignal }[] = [];
  const notifications: { message: string; level: string }[] = [];
  const messages: unknown[] = [];
  const abort = new AbortController();
  let selectHandler: SelectHandler = () => undefined;
  let confirmHandler: (call: { title: string; body: string }) => boolean = () => true;

  const api = {
    on: (name: string, handler: (event: any, ctx: ExtensionContext) => any) =>
      handlers.set(name, handler),
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
    registerFlag() {},
    registerShortcut() {},
    registerCommand: (
      name: string,
      command: { handler: (args: string, ctx: unknown) => unknown },
    ) => commands.set(name, command),
    getFlag: () => false,
    appendEntry() {},
    sendMessage: (message: unknown) => messages.push(message),
    events: { emit() {} },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: root,
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: SessionManager.inMemory(root),
    signal: abort.signal,
    ui: {
      notify: (message: string, level = "info") => notifications.push({ message, level }),
      setStatus() {},
      theme: { fg: (_color: string, text: string) => text },
      custom() {
        throw new Error("unexpected custom permission prompt");
      },
      select(title: string, options: string[], optionsArg?: { signal?: AbortSignal }) {
        const call = { title, options: [...options], signal: optionsArg?.signal };
        selectCalls.push(call);
        return selectHandler(call);
      },
      confirm(title: string, body: string, optionsArg?: { signal?: AbortSignal }) {
        const call = { title, body, signal: optionsArg?.signal };
        confirmCalls.push(call);
        return confirmHandler(call);
      },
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
    manager.releaseReset?.();
    abort.abort();
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx).catch(() => {});
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  const execute = async (params: Record<string, unknown>) => {
    const result = await tools
      .get("bash")!
      .execute("test", params, undefined, undefined, ctx as never);
    const text = result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .filter((part) => part.length > 0)
      .join("\n");
    const details = result.details as
      | { sandboxApproval?: { id?: string; state?: string } }
      | undefined;
    return {
      result,
      text,
      id: details?.sandboxApproval?.id,
      state: details?.sandboxApproval?.state,
    };
  };

  const request = async (command: string) => {
    const result = await execute({ command, timeout: TIMEOUT, [UNSANDBOXED]: true });
    assert.match(result.text, /pending/);
    assert.ok(result.id, result.text);
    return result.id;
  };

  const command = async (args: string) => {
    const registered = commands.get("sandbox");
    assert.ok(registered, "the /sandbox command must be registered");
    return registered.handler(args, ctx);
  };

  const disable = async () => {
    const registered = commands.get("sandbox-disable");
    assert.ok(registered, "the /sandbox-disable command must be registered");
    return registered.handler("", ctx);
  };

  const toolCall = (input: Record<string, unknown>) =>
    handlers.get("tool_call")!({ type: "tool_call", toolName: "bash", input }, ctx);

  return {
    root,
    manager,
    selectCalls: () => selectCalls,
    confirmCalls: () => confirmCalls,
    notifications,
    messages,
    setSelectHandler: (handler: SelectHandler) => {
      selectHandler = handler;
    },
    setConfirmHandler: (handler: (call: { title: string; body: string }) => boolean) => {
      confirmHandler = handler;
    },
    writeSettings: (settings: Record<string, unknown>) =>
      writeFileSync(settingsPath, JSON.stringify(settings)),
    execute,
    request,
    command,
    disable,
    toolCall,
  };
}

const APPROVED_RETRY = (command: string, id: string) => ({
  command,
  timeout: TIMEOUT,
  [UNSANDBOXED]: true,
  [APPROVAL_ID]: id,
});

test("the approval dialog shows the shell and command prefix it will run", async (t) => {
  const f = await fixture(t);
  const prefix = "export PI_REVIEW_EXECUTION_PLAN=shown";
  f.writeSettings({ shellPath: "/bin/sh", shellCommandPrefix: prefix });
  await f.request("printf reviewed");

  let inspected = false;
  f.setSelectHandler((call) => {
    if (call.options.some((option) => /^approve/i.test(option))) {
      inspected = true;
      return "Back";
    }
    if (inspected) return undefined;
    return call.options.find((option) => option.includes("pending")) ?? call.options[0];
  });
  await f.command("approvals");

  const shown = f
    .selectCalls()
    .flatMap((call) => [call.title, ...call.options])
    .join("\n");
  assert.ok(shown.includes("/bin/sh"), `the shell path must be part of the approval:\n${shown}`);
  assert.ok(shown.includes(prefix), `the command prefix must be part of the approval:\n${shown}`);
});

test("a retry runs only the shell execution plan that was approved", async (t) => {
  const f = await fixture(t);
  const command = `printf '%s' "$PI_REVIEW_EXECUTION_PLAN"`;
  f.writeSettings({
    shellPath: "/bin/sh",
    shellCommandPrefix: "export PI_REVIEW_EXECUTION_PLAN=old",
  });
  const id = await f.request(command);

  f.setSelectHandler(approveInQueue);
  await f.command("approvals");

  // The approved plan said "old"; a retry must either refuse or stay on that
  // exact plan, never silently run under the changed "new" prefix.
  f.writeSettings({
    shellPath: "/bin/sh",
    shellCommandPrefix: "export PI_REVIEW_EXECUTION_PLAN=new",
  });
  const retry = await f.execute(APPROVED_RETRY(command, id));
  if (retry.result.isError) {
    assert.match(retry.text, /refused/);
  } else {
    assert.equal(retry.text.trim(), "old");
  }
  assert.doesNotMatch(retry.text, /\bnew\b/);
});

test("selecting approve is explicit approval without a second confirm", async (t) => {
  const f = await fixture(t);
  const command = "printf select-only";
  const id = await f.request(command);

  let inspected = 0;
  f.setConfirmHandler(() => false);
  f.setSelectHandler((call) => {
    const approve = call.options.find((option) => /^approve/i.test(option));
    if (approve) {
      inspected += 1;
      return inspected === 1 ? approve : undefined;
    }
    if (inspected > 0) return undefined;
    return call.options.find((option) => option.includes("pending")) ?? call.options[0];
  });

  await f.command("approvals");
  assert.equal(
    f.confirmCalls().length,
    0,
    "an explicit approve selection must not depend on a confirm dialog",
  );

  const retry = await f.execute(APPROVED_RETRY(command, id));
  assert.equal(retry.result.isError, undefined, retry.text);
  assert.match(retry.text, /select-only/);
});

test("approval dialogs render terminal control characters visibly", async (t) => {
  const f = await fixture(t);
  await f.request("printf '\u001b[31mred\u001b[0m\u0007'");

  let inspected = false;
  f.setSelectHandler((call) => {
    if (call.options.some((option) => /^approve/i.test(option))) {
      inspected = true;
      return "Back";
    }
    if (inspected) return undefined;
    return call.options.find((option) => option.includes("pending")) ?? call.options[0];
  });
  await f.command("approvals");

  // Tab and newline are layout characters here; every other C0/C1 byte must be
  // escaped before a command reaches Pi's select rendering.
  const rawControl = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
  for (const call of f.selectCalls()) {
    assert.doesNotMatch(
      call.title,
      rawControl,
      `an approval title must not contain raw control characters: ${JSON.stringify(call.title)}`,
    );
    for (const option of call.options) {
      assert.doesNotMatch(
        option,
        rawControl,
        `an approval option must not contain raw control characters: ${JSON.stringify(option)}`,
      );
    }
  }

  const shown = f
    .selectCalls()
    .flatMap((call) => [call.title, ...call.options])
    .join("\n");
  assert.match(shown, /\\u001b|\\x1b|<ESC>|\bESC\b/i, "ESC must be shown as a visible escape");
  assert.match(shown, /\\u0007|\\x07|<BEL>|\bBEL\b/i, "BEL must be shown as a visible escape");
});

test("an unsandboxed request reaches pending without the normal network prompt", async (t) => {
  const f = await fixture(t);
  const command = "printf https://blocked.example";
  const request = { command, timeout: TIMEOUT, [UNSANDBOXED]: true };

  await assert.doesNotReject(
    async () => f.toolCall(request),
    "the normal domain precheck must not run for an unsandboxed request",
  );
  const pending = await f.execute(request);
  assert.match(pending.text, /pending/);
  assert.ok(pending.id);

  f.setSelectHandler(approveInQueue);
  await f.command("approvals");

  await assert.doesNotReject(
    async () => f.toolCall({ ...request, [APPROVAL_ID]: pending.id }),
    "the normal domain precheck must not run for an approved unsandboxed retry",
  );
  const retry = await f.execute(APPROVED_RETRY(command, pending.id));
  assert.equal(retry.result.isError, undefined, retry.text);
  assert.match(retry.text, /blocked\.example/);
});

test("disabling the sandbox aborts an open approval dialog", async (t) => {
  const f = await fixture(t);
  await f.request("printf dialog");

  let aborted = false;
  let inspected = false;
  f.setSelectHandler((call) => {
    if (call.options.some((option) => /^approve/i.test(option))) {
      inspected = true;
      return new Promise<string | undefined>((resolve) => {
        const finish = () => {
          aborted = true;
          resolve(undefined);
        };
        if (call.signal?.aborted) finish();
        else call.signal?.addEventListener("abort", finish, { once: true });
      });
    }
    if (inspected) return undefined;
    return call.options.find((option) => option.includes("pending")) ?? call.options[0];
  });

  const managing = f.command("approvals");
  await until(() => f.selectCalls().length >= 2, "the approval detail dialog must open");
  await f.disable();
  assert.equal(aborted, true, "disabling must abort the open approval dialog");
  await managing;
});

test("disabling invalidates approvals before awaiting the sandbox reset", async (t) => {
  const f = await fixture(t);
  const command = "printf disable-race-ran";
  const id = await f.request(command);
  f.setSelectHandler(approveInQueue);
  await f.command("approvals");

  let release!: () => void;
  f.manager.resetGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.manager.releaseReset = release;

  const disabling = f.disable();
  try {
    const retry = await f.execute(APPROVED_RETRY(command, id));
    assert.equal(retry.result.isError, true, retry.text);
    assert.match(retry.text, /refused/);
    assert.doesNotMatch(retry.text, /disable-race-ran/);
  } finally {
    release();
    f.manager.releaseReset = undefined;
    await disabling;
  }
});
