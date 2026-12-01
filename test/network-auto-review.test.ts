import type { ISandboxManager, SandboxRuntimeConfig } from "@carderne/sandbox-runtime";

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

import assert from "node:assert/strict";

import { DEFAULT_CONFIG } from "../src/config.ts";
import { createNetworkApproval, parseNetworkReview } from "../src/network-review.ts";
import { createSandboxedBashOps, networkAutoBlocker } from "../src/sandbox-runtime.ts";

const require = createRequire(import.meta.url);

// network.auto is Linux and Ubuntu 26.04 only. Pin the platform and serve a
// fake release so the blocker assertions run the same way on any host.
const originalPlatform = process.platform;
Object.defineProperty(process, "platform", { value: "linux", configurable: true });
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

function tempCwd(t: TestContext): string {
  const cwd = mkdtempSync(join(tmpdir(), "pi-sandbox-auto-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

const PROXY_ENV_VARS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

/** A parent proxy is an earlier, separate refusal; isolate the SOCKS decision. */
function withoutProxyEnv<T>(fn: () => T): T {
  const saved = PROXY_ENV_VARS.map((name) => [name, process.env[name]] as const);
  for (const name of PROXY_ENV_VARS) delete process.env[name];
  try {
    return fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("auto review is refused when the SOCKS proxy allows unauthenticated clients", () => {
  const config = {
    ...DEFAULT_CONFIG,
    network: { ...DEFAULT_CONFIG.network!, allowUnauthenticatedSocksProxy: true },
  };

  const blocker = withoutProxyEnv(() => networkAutoBlocker(config));

  assert.match(
    blocker ?? "",
    /SOCKS/i,
    "auto review must be refused when another local process can use the SOCKS proxy without auth",
  );
});

test("parseNetworkReview rejects duplicate JSON keys", () => {
  for (const text of [
    '{"allow":true,"reason":"Requested documentation","allow":false}',
    '{"allow":false,"reason":"Not requested","allow":true}',
    '{"allow":true,"reason":"first","reason":"second"}',
    '{"allow":true,"allow":true,"reason":"Requested documentation"}',
  ]) {
    assert.equal(parseNetworkReview(text), undefined, text);
  }
});

test("network approvals fail closed when the review repeats a JSON key", async () => {
  const approval = createNetworkApproval(
    "curl https://docs.example.org/",
    async () => '{"allow":false,"reason":"Not requested","allow":true}',
  );

  assert.equal(await approval({ host: "docs.example.org", port: 443 }), false);
});

test("a pre-aborted auto exec never starts the auto manager or spawns", async (t) => {
  const cwd = tempCwd(t);
  const childProcess = require("node:child_process") as {
    spawn: (...args: unknown[]) => unknown;
  };
  const originalSpawn = childProcess.spawn;
  const spawnCalls: unknown[][] = [];
  childProcess.spawn = (...args: unknown[]) => {
    spawnCalls.push(args);
    throw new Error("spawn called");
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  });

  // Any read proves a dedicated auto manager was initialized for an already
  // cancelled command. The trap throws so that path cannot reach spawn.
  let runtimeConfigReads = 0;
  const runtimeConfig = new Proxy({} as SandboxRuntimeConfig, {
    get() {
      runtimeConfigReads += 1;
      throw new Error("auto runtime config was read");
    },
  });

  let approvals = 0;
  const manager = {
    getConfig: () => undefined,
    getSocksProxyPort: () => undefined,
    cleanupAfterCommand: () => {},
    wrapWithSandbox: async (command: string) => command,
  } as unknown as ISandboxManager;
  const exec = createSandboxedBashOps(manager, undefined, false, {
    runtimeConfig,
    createApproval: () => async () => {
      approvals += 1;
      return true;
    },
  }).exec;

  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    exec("true", cwd, { onData: () => {}, signal: controller.signal }),
    new Error("aborted"),
  );
  assert.equal(runtimeConfigReads, 0, "the auto manager must not start after abort");
  assert.equal(spawnCalls.length, 0, "the command must not spawn after abort");
  assert.equal(approvals, 0);
});
