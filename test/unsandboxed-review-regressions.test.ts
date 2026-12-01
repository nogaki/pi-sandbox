/**
 * Regression contract for /sandbox approvals:
 * - the dialog, the approval record, and the retry use one execution-plan snapshot;
 * - an answer that the dialog did not offer is rejected without acting;
 * - cancelling or aborting a detail closes the flow instead of reopening the list;
 * - the bash call renderer escapes terminal control characters.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  type ExtensionAPI,
  type ExtensionContext,
  initTheme,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

const FACTORY_KEY = Symbol.for("pi-sandbox.test.unsandboxed-review-regressions-factory");
const runtimeEntry = import.meta.resolve("@carderne/sandbox-runtime");

// Replace only createSandboxManager so the extension runs its real approval
// wiring without starting bubblewrap. Every other runtime export is unchanged.
const fakeRuntimeSource = `
const factoryKey = Symbol.for("pi-sandbox.test.unsandboxed-review-regressions-factory");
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-unsandboxed-regressions-")));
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
  const notifications: { message: string; level: string }[] = [];
  const abort = new AbortController();
  let selectHandler: SelectHandler = () => undefined;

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
    sendMessage() {},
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
      confirm() {
        throw new Error("unsandboxed approval must not use a second confirm dialog");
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
    return { result, text };
  };

  const request = async (command: string) => {
    const result = await execute({ command, timeout: TIMEOUT, [UNSANDBOXED]: true });
    assert.match(result.text, /pending/);
    const id = /ID: ([0-9a-f-]+)/.exec(result.text)?.[1];
    assert.ok(id, result.text);
    return id;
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

  return {
    root,
    manager,
    selectCalls: () => selectCalls,
    setSelectHandler: (handler: SelectHandler) => {
      selectHandler = handler;
    },
    bashTool: () => tools.get("bash")!,
    writeSettings: (settings: Record<string, unknown>) =>
      writeFileSync(settingsPath, JSON.stringify(settings)),
    execute,
    request,
    command,
    disable,
  };
}

const APPROVED_RETRY = (command: string, id: string) => ({
  command,
  timeout: TIMEOUT,
  [UNSANDBOXED]: true,
  [APPROVAL_ID]: id,
});

const pendingLabel = (call: DialogCall) => {
  const label = call.options.find((option) => option.includes("pending"));
  assert.ok(label, `the queue must offer the pending record: ${call.options.join(" | ")}`);
  return label;
};

test("an approved retry executes the exact execution-plan snapshot the dialog showed", async (t) => {
  const f = await fixture(t);
  const command = `printf '%s' "$PI_REVIEW_EXECUTION_PLAN"`;
  f.writeSettings({
    shellPath: "/bin/sh",
    shellCommandPrefix: "export PI_REVIEW_EXECUTION_PLAN=old",
  });
  const id = await f.request(command);

  // The ambient settings change before the review. The queue and detail must
  // keep the snapshot captured with the request, not re-read the new plan.
  f.writeSettings({
    shellPath: "/bin/sh",
    shellCommandPrefix: "export PI_REVIEW_EXECUTION_PLAN=new",
  });

  f.setSelectHandler(approveInQueue);
  await f.command("approvals");

  const shown = f
    .selectCalls()
    .flatMap((call) => [call.title, ...call.options])
    .join("\n");
  assert.match(
    shown,
    /PI_REVIEW_EXECUTION_PLAN=old/,
    `the dialog must show the approved shell plan:\n${shown}`,
  );
  assert.doesNotMatch(
    shown,
    /PI_REVIEW_EXECUTION_PLAN=new/,
    `the dialog must not adopt a plan configured after the request:\n${shown}`,
  );

  // The retry must run the plan the user saw and approved, never the newly
  // configured one.
  const retry = await f.execute(APPROVED_RETRY(command, id));
  assert.equal(retry.result.isError, undefined, retry.text);
  assert.equal(retry.text.trim(), "old");
  assert.doesNotMatch(retry.text, /\bnew\b/);
});

test("an answer that was not among the offered queue options is rejected", async (t) => {
  const f = await fixture(t);
  const command = "printf forged-queue-option";
  const id = await f.request(command);

  let calls = 0;
  f.setSelectHandler(() => {
    calls += 1;
    return calls === 1 ? "Approve exact retry" : undefined;
  });
  await f.command("approvals");

  assert.equal(
    f.selectCalls().length,
    1,
    "a forged answer must close the queue instead of reopening it",
  );
  const retry = await f.execute(APPROVED_RETRY(command, id));
  assert.equal(retry.result.isError, true, retry.text);
  assert.match(retry.text, /refused/);
});

test("approve is rejected when the current page does not offer it", async (t) => {
  const f = await fixture(t);
  // A long command needs a second detail page; approve is only offered last.
  const command = `printf forged-page-approve; # ${"x".repeat(4000)}`;
  const id = await f.request(command);

  let forged = false;
  f.setSelectHandler((call) => {
    if (forged) return undefined;
    if (call.title.startsWith("Unsandboxed approvals")) return pendingLabel(call);
    forged = true;
    return "Approve exact retry";
  });
  await f.command("approvals");

  assert.equal(
    f.selectCalls().length,
    2,
    "an option that the page did not offer must close the dialog",
  );
  const retry = await f.execute(APPROVED_RETRY(command, id));
  assert.equal(retry.result.isError, true, retry.text);
  assert.match(retry.text, /refused/);
});

test("cancelling a detail dialog does not reopen the approval list", async (t) => {
  const f = await fixture(t);
  const command = "printf cancel-no-list";
  const id = await f.request(command);

  let detailVisits = 0;
  let cancelled = false;
  f.setSelectHandler((call) => {
    if (cancelled) return undefined;
    if (call.title.startsWith("Unsandboxed approvals")) return pendingLabel(call);
    detailVisits += 1;
    // Back returns to the list; cancelling the detail must then close it all.
    if (detailVisits === 1) return "Back";
    cancelled = true;
    return undefined;
  });
  await f.command("approvals");

  assert.equal(
    f.selectCalls().length,
    4,
    "Back reopens the list, but cancelling the detail must not open it again",
  );
  const retry = await f.execute(APPROVED_RETRY(command, id));
  assert.equal(retry.result.isError, true, retry.text);
});

test("disabling the sandbox while the detail is open does not reopen the list", async (t) => {
  const f = await fixture(t);
  await f.request("printf abort-no-list");
  let closed = false;

  f.setSelectHandler((call) => {
    if (closed) return undefined;
    if (call.title.startsWith("Unsandboxed approvals")) return pendingLabel(call);
    return new Promise<string | undefined>((resolve) => {
      const finish = () => {
        closed = true;
        resolve(undefined);
      };
      if (call.signal?.aborted) finish();
      else call.signal?.addEventListener("abort", finish, { once: true });
    });
  });

  const managing = f.command("approvals");
  await until(() => f.selectCalls().length >= 2, "the approval detail dialog must open");
  await f.disable();
  await managing;

  assert.equal(
    f.selectCalls().length,
    2,
    "an aborted dialog must close the flow instead of showing the list again",
  );
});

test("the sandboxed bash call display escapes terminal control characters", async (t) => {
  const f = await fixture(t);
  // The stock shell renderer uses Pi's theme singleton, so initialize it.
  initTheme("dark", false);
  const tool = f.bashTool() as Parameters<ExtensionAPI["registerTool"]>[0] & {
    renderCall?: (
      args: unknown,
      theme: unknown,
      context: unknown,
    ) => { render(width: number): string[] };
  };
  assert.equal(
    typeof tool.renderCall,
    "function",
    "the sandboxed bash tool must render its own call so a command cannot drive the terminal",
  );

  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const render = (command: string, expanded: boolean) => {
    const component = tool.renderCall!({ command, timeout: TIMEOUT }, theme, {
      args: {},
      toolCallId: "test-call",
      invalidate: () => {},
      lastComponent: undefined,
      state: {},
      cwd: f.root,
      executionStarted: false,
      argsComplete: true,
      isPartial: true,
      expanded,
      showImages: false,
      isError: false,
      durationMs: undefined,
      outputPad: 1,
      keyText: (key: string) => key,
      keyHint: (_key: string, text: string) => text,
    });
    return component.render(80).join("\n");
  };

  const attack = "\u001b[1;1H";
  const malicious = `printf '${attack}\u0007\u000b\u0000\u009b'`;
  // Theme styling legitimately emits SGR sequences; only the raw command bytes
  // are under test. The attack sequence is not SGR, so it cannot hide there.
  const rawCommandControl = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
  const withoutStyling = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
  for (const expanded of [false, true]) {
    const text = render(malicious, expanded);
    assert.ok(
      !text.includes(attack),
      `the ${expanded ? "expanded" : "collapsed"} display must not pass a raw terminal escape through: ${JSON.stringify(text)}`,
    );
    assert.doesNotMatch(
      withoutStyling(text),
      rawCommandControl,
      `the ${expanded ? "expanded" : "collapsed"} display must escape command control characters: ${JSON.stringify(text)}`,
    );
    assert.match(text, /printf/, "the command text must stay visible");
  }
});
