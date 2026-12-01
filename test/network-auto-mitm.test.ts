import { createRequire, syncBuiltinESMExports } from "node:module";
import test, { after } from "node:test";

import assert from "node:assert/strict";

import { DEFAULT_CONFIG } from "../src/config.ts";

// network.auto is Linux/Ubuntu-gated; pin the platform and serve the supported
// release so this test only exercises the proxy-combination decision on any host.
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

test("auto review is refused when network.mitmProxy is configured", () => {
  assert.equal(
    withoutProxyEnv(() => networkAutoBlocker(safeConfig)),
    undefined,
    "the control config must pass so the mitmProxy refusal is the reason",
  );

  const mitmConfig = {
    ...safeConfig,
    network: {
      ...safeConfig.network,
      // An external MITM proxy forwards matched traffic outside the runtime's
      // reviewed proxy path, so auto review cannot prove it sees every egress.
      mitmProxy: { socketPath: "/tmp/pi-sandbox-mitm.sock", domains: ["example.org"] },
    },
  };

  const blocker = withoutProxyEnv(() => networkAutoBlocker(mitmConfig));
  assert.match(
    blocker ?? "",
    /mitmProxy|MITM/i,
    "auto review must be refused when the runtime hands traffic to network.mitmProxy",
  );
});
