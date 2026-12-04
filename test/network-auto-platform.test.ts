import { createRequire, syncBuiltinESMExports } from "node:module";
import test, { after } from "node:test";

import assert from "node:assert/strict";

import { DEFAULT_CONFIG } from "../src/config.ts";

// The gate checks process.platform before /etc/os-release. Pin both so the
// result does not depend on the host running the test.
const originalPlatform = process.platform;
Object.defineProperty(process, "platform", { value: "linux", configurable: true });
after(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

const require = createRequire(import.meta.url);
const realFs = require("node:fs") as typeof import("node:fs");
const originalReadFileSync = realFs.readFileSync;
let osRelease = 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="26.04"\n';

// The blocker reads /etc/os-release. Serve a fake release so both sides of the
// version gate can be exercised on any host.
realFs.readFileSync = ((path: unknown, options?: unknown) => {
  if (path === "/etc/os-release") return osRelease;
  return originalReadFileSync(path as Parameters<typeof realFs.readFileSync>[0], options as never);
}) as typeof realFs.readFileSync;
syncBuiltinESMExports();
after(() => {
  realFs.readFileSync = originalReadFileSync;
  syncBuiltinESMExports();
});

const { networkAutoBlocker } = await import("../src/sandbox-runtime.ts");

const PROXY_ENV_VARS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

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

const safeConfig = {
  ...DEFAULT_CONFIG,
  network: {
    ...DEFAULT_CONFIG.network!,
    allowedDomains: [],
    deniedDomains: [],
    allowUnauthenticatedSocksProxy: false,
    allowAllUnixSockets: false,
  },
};

test("auto review is restricted to Ubuntu 26.04", () => {
  osRelease = 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n';
  const older = withoutProxyEnv(() => networkAutoBlocker(safeConfig));
  assert.match(
    older ?? "",
    /26\.04/,
    "an older Ubuntu release must be refused with the supported release named",
  );

  osRelease = 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="26.04"\n';
  assert.equal(
    withoutProxyEnv(() => networkAutoBlocker(safeConfig)),
    undefined,
    "Ubuntu 26.04 with a safe proxy setup must be accepted",
  );
});

test("auto review accepts an explicit opt-in to unrestricted Unix sockets", () => {
  osRelease = 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="26.04"\n';
  const config = {
    ...safeConfig,
    network: { ...safeConfig.network, allowAllUnixSockets: true },
  };
  assert.equal(withoutProxyEnv(() => networkAutoBlocker(config)), undefined);
  assert.match(
    withoutProxyEnv(() =>
      networkAutoBlocker({
        ...config,
        network: { ...config.network, allowUnixSockets: ["/tmp/example.sock"] },
      }),
    ) ?? "",
    /allowed UNIX sockets/,
  );
});
