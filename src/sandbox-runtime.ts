import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createSandboxManager,
  type ISandboxManager,
  type NetworkHostPattern,
  type SandboxDependencyCheck,
  type SandboxRuntimeConfig,
} from "@carderne/sandbox-runtime";
import { type BashOperations, getShellConfig } from "@earendil-works/pi-coding-agent";

import { type SandboxConfig } from "./config.ts";
import { canonicalizePath, resolveGlobPattern } from "./policy.ts";

export interface SessionAllowances {
  domains: string[];
  readPaths: string[];
  writePaths: string[];
}

export interface EffectiveAllowances {
  domains: string[];
  readPaths: string[];
  writePaths: string[];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function resolveSshAgentSocketPath(sshAuthSock: string | undefined): string | undefined {
  if (!sshAuthSock) return undefined;
  try {
    const resolved = realpathSync(sshAuthSock);
    return statSync(resolved).isSocket() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function resolveUnixSockets(config: SandboxConfig): string[] | undefined {
  const sockets = [...(config.network?.allowUnixSockets ?? [])];
  if (config.network?.allowSSHAgentSocket) {
    const agentSocket = resolveSshAgentSocketPath(process.env.SSH_AUTH_SOCK);
    if (agentSocket) sockets.push(agentSocket);
  }
  if (sockets.length === 0) return config.network?.allowUnixSockets;
  return unique(sockets);
}

const canonicalizeFilesystemPatterns = (paths: string[], baseCwd?: string) =>
  unique(
    paths.flatMap((path) => {
      if (path.includes("*")) return resolveGlobPattern(path, baseCwd);
      const absolutePath = resolve(baseCwd ?? process.cwd(), path.replace(/^~(?=$|\/)/, homedir()));
      return [absolutePath, canonicalizePath(path, baseCwd)];
    }),
  );

const isPlatformLinuxOrAndroid = (platform: NodeJS.Platform) =>
  platform === "linux" || platform === "android";

/**
 * The runtime strips a trailing `/**` to the directory itself, then drops any
 * remaining glob on Linux because bubblewrap needs real paths. A literal target
 * that is absent gets a placeholder bind, which breaks the command; skip it in a
 * per-command wrap override so the session config stays untouched. Re-evaluated
 * on every command, so a target created later is protected again.
 */
const RUNTIME_GLOB_CHARS = /[*?[\]]/;

function isMissingLiteralTarget(path: string): boolean {
  const literal = path.replace(/\/\*\*$/, "") || "/";
  if (RUNTIME_GLOB_CHARS.test(literal)) return false;
  try {
    lstatSync(literal);
    return false;
  } catch (error) {
    // Only a confirmed absence is skipped: a broken symlink still lstats, and an
    // unreadable target must keep its deny rule rather than fail open.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  // lstat follows intermediate components, so a dangling parent symlink also
  // reports ENOENT. Walk up to the deepest existing ancestor: a plain missing
  // directory can be skipped, but an existing symlink keeps the rule as written.
  for (let ancestor = dirname(literal); ; ancestor = dirname(ancestor)) {
    try {
      return !lstatSync(ancestor).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      if (ancestor === dirname(ancestor)) return false;
    }
  }
}

function denyWriteWrapConfig(
  manager: ISandboxManager,
  platform: NodeJS.Platform,
): Partial<SandboxRuntimeConfig> | undefined {
  if (!isPlatformLinuxOrAndroid(platform)) return undefined;
  const config = manager.getConfig();
  if (!config?.filesystem || config.filesystem.disabled) return undefined;
  const denyWrite = config.filesystem.denyWrite.filter((path) => !isMissingLiteralTarget(path));
  // The runtime treats a per-call filesystem override as enabled, so only pass
  // one when filesystem sandboxing is live; other fields fall back to the session.
  return { filesystem: { denyWrite } } as Partial<SandboxRuntimeConfig>;
}

export function supportsSandboxPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || isPlatformLinuxOrAndroid(platform);
}

const EXTERNAL_PROXY_ENV = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

function ubuntuRelease(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const release = readFileSync("/etc/os-release", "utf-8");
    // Both `ID=ubuntu` and `ID="ubuntu"` are valid os-release syntax.
    if (!/^ID="?ubuntu"?$/m.test(release)) return undefined;
    return /^VERSION_ID="?([^"\n]+)"?$/m.exec(release)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Auto review relies on every egress going through the per-command proxy. An
 * upstream proxy or an allowed UNIX socket can carry traffic around that
 * boundary, so refuse auto instead of claiming isolation we cannot verify.
 * Runtime dependency errors and warnings (including a missing seccomp helper)
 * mean the same boundary cannot be confirmed.
 */
export function networkAutoBlocker(
  config: SandboxConfig,
  dependencies?: SandboxDependencyCheck,
): string | undefined {
  const release = ubuntuRelease();
  if (release !== "26.04") {
    return `network.auto is supported on Ubuntu 26.04 only (platform: ${process.platform}${
      release ? `, Ubuntu ${release}` : ""
    })`;
  }
  if (dependencies?.errors.length) {
    return `network.auto requires a working sandbox: ${dependencies.errors.join("; ")}`;
  }
  if (dependencies?.warnings.length) {
    return `network.auto cannot verify sandbox isolation: ${dependencies.warnings.join("; ")}`;
  }
  const parentProxy = config.network?.parentProxy;
  if (parentProxy?.http || parentProxy?.https) {
    return "network.auto cannot guarantee isolation with network.parentProxy configured";
  }
  // An external proxy replaces the runtime's own proxy and does its own
  // filtering, so it never asks the reviewer.
  if (config.network?.httpProxyPort !== undefined || config.network?.socksProxyPort !== undefined) {
    return "network.auto cannot review traffic through network.httpProxyPort or network.socksProxyPort";
  }
  // mitmProxy hands matched traffic to an external proxy, so the per-connection
  // review never sees every egress.
  if (config.network?.mitmProxy) {
    return "network.auto cannot review traffic sent to network.mitmProxy";
  }
  const proxyVariable = EXTERNAL_PROXY_ENV.find((name) => process.env[name]?.trim());
  if (proxyVariable) {
    return `network.auto cannot guarantee isolation with ${proxyVariable} set`;
  }
  if (config.network?.allowAllUnixSockets) {
    return "network.auto cannot guarantee isolation with network.allowAllUnixSockets";
  }
  if (resolveUnixSockets(config)?.length) {
    return "network.auto cannot guarantee isolation with allowed UNIX sockets";
  }
  // Without authentication, another local process can use the per-command
  // SOCKS proxy and bypass the per-connection review.
  if (config.network?.allowUnauthenticatedSocksProxy) {
    return "network.auto cannot guarantee isolation with network.allowUnauthenticatedSocksProxy";
  }
  return undefined;
}

export interface AutoNetworkOptions {
  /** Runtime config for the dedicated per-command session. */
  runtimeConfig: SandboxRuntimeConfig;
  /** Bind the reviewer to one command; unmatched hosts are reviewed at connect time. */
  createApproval: (
    command: string,
    /** Aborted when the command ends; a verdict after that must be denied. */
    signal?: AbortSignal,
  ) => (destination: NetworkHostPattern) => Promise<boolean>;
}

function sandboxRuntimeReadPaths(platform: NodeJS.Platform): string[] {
  if (!isPlatformLinuxOrAndroid(platform)) return [];

  // apply-seccomp executes inside the Bubblewrap namespace, so broad rules
  // such as denyRead: ["/home"] must not hide the runtime's bundled helper.
  const runtimeEntryUrl = import.meta.resolve("@carderne/sandbox-runtime");
  let helperUrl: URL;
  try {
    helperUrl = new URL("../vendor/seccomp", runtimeEntryUrl);
  } catch {
    // A non-file resolver (for example a test loader serving the runtime from a
    // data: URL) has no vendor directory to expose.
    return [];
  }
  return [fileURLToPath(helperUrl)];
}

export function resolveAllowances(
  config: SandboxConfig,
  allowances?: SessionAllowances,
): EffectiveAllowances {
  const writePaths = unique([
    ...(config.filesystem?.allowWrite ?? []),
    ...(allowances?.writePaths ?? []),
  ]);

  return {
    domains: unique([...(config.network?.allowedDomains ?? []), ...(allowances?.domains ?? [])]),
    readPaths: unique([
      ...(config.filesystem?.allowRead ?? []),
      ...(allowances?.readPaths ?? []),
      ...writePaths,
    ]),
    writePaths,
  };
}

export function buildRuntimeConfig(
  config: SandboxConfig,
  allowances?: SessionAllowances,
  platform: NodeJS.Platform = process.platform,
  baseCwd: string = process.cwd(),
): SandboxRuntimeConfig {
  const effective = resolveAllowances(config, allowances);

  // When network sandboxing is disabled, omit `allowedDomains` so the runtime's
  // `needsNetworkRestriction` stays false: no `--unshare-net`, no proxy. The
  // `network` object itself must remain present — the runtime reads other keys
  // off it unconditionally (e.g. `network.parentProxy` at initialize). Filesystem
  // policies are unaffected.
  // Strip `allowedDomains` from the spread so the disabled branch can truly omit
  // it (it is re-added below in the non-disabled branch).
  const {
    disabled: networkDisabledFlag,
    allowedDomains: _allowedDomains,
    allowSSHAgentSocket: _allowSSHAgentSocket,
    auto: _auto,
    ...networkConfig
  } = config.network ?? {};
  // Only an explicit boolean `true` may turn network isolation off. A malformed
  // value from a hand-edited config must fail closed and stay sandboxed.
  const networkDisabled = networkDisabledFlag === true;

  const runtimeConfig: SandboxRuntimeConfig = {
    network: {
      ...networkConfig,
      // Omit allowedDomains when disabled; the runtime treats `undefined` as
      // "no network restriction configured".
      ...(networkDisabled ? {} : { allowedDomains: effective.domains }),
      deniedDomains: config.network?.deniedDomains ?? [],
      allowUnixSockets: resolveUnixSockets(config),
    } as SandboxRuntimeConfig["network"],
    filesystem: {
      disabled: config.filesystem?.disabled,
      denyRead: canonicalizeFilesystemPatterns(config.filesystem?.denyRead ?? [], baseCwd),
      allowRead: canonicalizeFilesystemPatterns(
        [...effective.readPaths, ...sandboxRuntimeReadPaths(platform)],
        baseCwd,
      ),
      allowWrite: canonicalizeFilesystemPatterns(effective.writePaths, baseCwd),
      denyWrite: canonicalizeFilesystemPatterns(config.filesystem?.denyWrite ?? [], baseCwd),
      // Forwarded for @carderne/sandbox-runtime PR #21. The cast is only
      // needed until a released runtime type carries the field.
      denyMandatoryCwdFiles: config.filesystem?.denyMandatoryCwdFiles,
    } as SandboxRuntimeConfig["filesystem"],
    ignoreViolations: config.ignoreViolations,
    credentials: config.credentials,
    enableWeakerNestedSandbox: config.enableWeakerNestedSandbox,
    allowBrowserProcess: config.allowBrowserProcess,
    allowProcessSignals: config.allowProcessSignals,
    allowPty: config.allowPty,
    enableWeakerNetworkIsolation: true,
    allowAppleEvents: config.allowAppleEvents,
  };

  return runtimeConfig;
}

export async function initializeSandbox(
  manager: ISandboxManager,
  config: SandboxConfig,
  allowances?: SessionAllowances,
  baseCwd: string = process.cwd(),
): Promise<void> {
  const runtimeConfig = buildRuntimeConfig(config, allowances, process.platform, baseCwd);
  // The runtime checks its live allowlist. Permission prompts happen before
  // execution; a callback capturing this initial list could re-allow removed domains.
  await manager.initialize(runtimeConfig);
}

export function updateSandboxConfig(
  manager: ISandboxManager,
  config: SandboxConfig,
  allowances: SessionAllowances,
  baseCwd: string = process.cwd(),
): void {
  // Permission updates must not tear down the proxy used by concurrent commands.
  // Network rules apply immediately; new commands pick up filesystem rules when wrapped.
  manager.updateConfig(buildRuntimeConfig(config, allowances, process.platform, baseCwd));
}

export function supportsNodeEnvProxy(version: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  return (major === 22 && minor >= 21) || major >= 24;
}

/** Drop session-only grants in place, so a later re-enable starts clean. */
export function clearSessionAllowances(allowances: SessionAllowances): void {
  allowances.domains.length = 0;
  allowances.readPaths.length = 0;
  allowances.writePaths.length = 0;
}

const EXIT_STDIO_GRACE_MS = 100;

/**
 * Wait for a child process to exit without hanging on inherited stdio handles.
 *
 * After exit, keep reading while output is active. If a detached descendant
 * holds the pipes open but leaves them idle, release them after a short grace.
 */
function waitForChildProcess(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    const cleanup = () => {
      if (postExitTimer) {
        clearTimeout(postExitTimer);
        postExitTimer = undefined;
      }
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    };

    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    };

    const maybeFinalizeAfterExit = () => {
      if (!exited || settled) return;
      if (stdoutEnded && stderrEnded) finalize(exitCode);
    };

    const armIdleTimer = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
    };

    const onData = () => {
      if (exited && !settled) armIdleTimer();
    };

    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };

    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };

    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      maybeFinalizeAfterExit();
      if (!settled) armIdleTimer();
    };

    const onClose = (code: number | null) => {
      finalize(code);
    };

    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}

export function createSandboxedBashOps(
  manager: ISandboxManager,
  shellPath?: string,
  sshProxy = true,
  auto?: AutoNetworkOptions,
): BashOperations {
  /**
   * Auto review needs a reviewer bound to this command and a fresh proxy that
   * only exists for it. A failure here is fatal: the command must not fall back
   * to running outside the sandbox.
   */
  const startAutoManager = async (
    command: string,
    signal?: AbortSignal,
  ): Promise<ISandboxManager | undefined> => {
    if (!auto) return undefined;
    if (signal?.aborted) throw new Error("aborted");
    const dedicated = createSandboxManager();
    try {
      const approve = auto.createApproval(command, signal);
      // Enforce the late-verdict rule at the trust boundary too: the runtime
      // reads this return value to decide egress.
      await dedicated.initialize(auto.runtimeConfig, async (destination) => {
        if (signal?.aborted) return false;
        const allowed = await approve(destination);
        return allowed && signal?.aborted !== true;
      });
      return dedicated;
    } catch (error) {
      try {
        await dedicated.reset();
      } catch {
        // Ignore cleanup errors; the initialization failure is what matters.
      }
      throw new Error(
        `Sandbox network auto initialization failed: ${error instanceof Error ? error.message : error}`,
      );
    }
  };

  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      // Check before any manager or reviewer work: an already cancelled command
      // must not initialize a proxy, call the reviewer, or spawn anything.
      if (signal?.aborted) throw new Error("aborted");
      if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);

      const { shell, args } = getShellConfig(shellPath);
      // A review that outlives the command must be cancelled, so no verdict
      // lands after the connection it was meant to police is gone.
      const reviewAbort = new AbortController();
      const abortReview = () => reviewAbort.abort();
      signal?.addEventListener("abort", abortReview, { once: true });
      let autoManager: ISandboxManager | undefined;
      let wrapped = false;

      try {
        autoManager = await startAutoManager(command, reviewAbort.signal);
        const commandManager = autoManager ?? manager;
        // Initialization may have taken a while; the command could be cancelled by now.
        if (signal?.aborted) throw new Error("aborted");
        // OpenSSH does not honor ALL_PROXY, unlike most of the tools that use
        // the sandbox network proxy. Install a shell function so ordinary
        // `ssh host` commands use the runtime's local SOCKS proxy too. This is
        // deliberately opt-in at the config layer, but enabled by default.
        const socksProxyPort = sshProxy ? commandManager.getSocksProxyPort() : undefined;
        const sshProxyCommand =
          process.platform === "darwin" && socksProxyPort !== undefined
            ? `ssh() { /usr/bin/ssh -o 'ProxyCommand=/usr/bin/nc -X 5 -x localhost:${socksProxyPort} %h %p' "$@"; }; `
            : "";
        const wrappedCommand = await commandManager.wrapWithSandbox(
          `${sshProxyCommand}${command}`,
          shell,
          denyWriteWrapConfig(commandManager, process.platform),
        );
        wrapped = true;
        if (signal?.aborted) throw new Error("aborted");

        const child = spawn(shell, [...args, wrappedCommand], {
          cwd,
          env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

        let timedOut = false;
        let timeoutHandle: NodeJS.Timeout | undefined;

        const killProcessGroup = () => {
          if (!child.pid) return;
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        };

        if (timeout !== undefined && timeout > 0) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            // The connection is about to be killed, so a pending verdict can
            // no longer apply to it.
            reviewAbort.abort();
            killProcessGroup();
          }, timeout * 1000);
        }

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        signal?.addEventListener("abort", killProcessGroup, { once: true });
        child.once("exit", abortReview);
        // An abort that fired while wrapping would have missed the listener.
        if (signal?.aborted) killProcessGroup();

        try {
          const exitCode = await waitForChildProcess(child);
          if (signal?.aborted) throw new Error("aborted");
          if (timedOut) throw new Error(`timeout:${timeout}`);
          return { exitCode };
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          child.removeListener("exit", abortReview);
          signal?.removeEventListener("abort", killProcessGroup);
        }
      } finally {
        // Run on every path, including abort after wrapping and a failed spawn,
        // so per-command mount points and bridges are not leaked.
        signal?.removeEventListener("abort", abortReview);
        reviewAbort.abort();
        if (autoManager) {
          // A successful wrap may have created per-command mounts, so release
          // them on the dedicated manager before tearing its session down.
          if (wrapped) {
            try {
              autoManager.cleanupAfterCommand();
            } catch {
              // Ignore cleanup errors; reset still runs.
            }
          }
          try {
            await autoManager.reset();
          } catch {
            // Ignore cleanup errors.
          }
        } else if (wrapped) {
          // A wrap may have created per-command state. If wrapping never
          // succeeded (including an auto init failure), the shared manager has
          // nothing to clean up for this command.
          manager.cleanupAfterCommand();
        }
      }
    },
  };
}
