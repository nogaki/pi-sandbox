import type { ISandboxManager, SandboxRuntimeConfig } from "@carderne/sandbox-runtime";

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock, type TestContext } from "node:test";

import assert from "node:assert/strict";

import { createSandboxedBashOps } from "../src/sandbox-runtime.ts";

function sandboxRoot(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-deny-write-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function managerConfig(
  root: string,
  denyWrite: string[],
  denyRead: string[] = [],
): SandboxRuntimeConfig {
  return {
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: {
      disabled: false,
      denyRead,
      allowRead: [root],
      allowWrite: [root],
      denyWrite,
    },
  };
}

interface WrapCall {
  command: string;
  shell: string | undefined;
  customConfig: Partial<SandboxRuntimeConfig> | undefined;
}

function createFakeManager(config: SandboxRuntimeConfig) {
  const wrapCalls: WrapCall[] = [];
  const configWrites: string[] = [];

  const manager = {
    getConfig: () => config,
    initialize: async () => configWrites.push("initialize"),
    updateConfig: () => configWrites.push("updateConfig"),
    reset: async () => configWrites.push("reset"),
    cleanupAfterCommand: () => {},
    wrapWithSandbox: async (
      command: string,
      shell?: string,
      customConfig?: Partial<SandboxRuntimeConfig>,
    ) => {
      wrapCalls.push({ command, shell, customConfig });
      return command;
    },
  } as unknown as ISandboxManager;

  return { manager, wrapCalls, configWrites };
}

/** Custom config wins per field over the manager's session config. */
function effectiveDenyWrite(call: WrapCall | undefined, config: SandboxRuntimeConfig): string[] {
  return call?.customConfig?.filesystem?.denyWrite ?? config.filesystem.denyWrite;
}

function effectiveDenyRead(call: WrapCall | undefined, config: SandboxRuntimeConfig): string[] {
  return call?.customConfig?.filesystem?.denyRead ?? config.filesystem.denyRead;
}

function hasTarget(paths: string[], name: string): boolean {
  return paths.some((path) => path.endsWith(`/${name}`));
}

/** The per-command override is Linux-only, so pin the platform instead of trusting the host. */
async function onPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  mock.property(process, "platform", platform);
  try {
    return await fn();
  } finally {
    mock.restoreAll();
  }
}

test("exec drops a missing denyWrite target per command without changing the manager config", async (t) => {
  const root = sandboxRoot(t);
  const existing = join(root, "existing-secret");
  const missing = join(root, "missing-secret");
  const missingRead = join(root, "missing-read");
  writeFileSync(existing, "secret\n");

  const config = managerConfig(root, [existing, missing], [missingRead]);
  const snapshot = structuredClone(config);
  const fake = createFakeManager(config);
  const exec = createSandboxedBashOps(fake.manager, undefined, false).exec;

  await onPlatform("linux", async () => {
    const { exitCode } = await exec("true", root, { onData: () => {} });

    assert.equal(exitCode, 0);
    assert.equal(fake.wrapCalls.length, 1);
    const call = fake.wrapCalls[0];
    assert.ok(call?.customConfig, "exec must pass a per-command wrap override");

    const denyWrite = effectiveDenyWrite(call, config);
    // Existing targets stay protected.
    assert.ok(denyWrite.includes(existing), denyWrite.join(", "));
    // The Linux runtime cannot bind a placeholder over a target that does not exist.
    assert.equal(hasTarget(denyWrite, "missing-secret"), false, denyWrite.join(", "));

    // Only denyWrite is filtered; denyRead targets survive whether they exist or not.
    assert.ok(effectiveDenyRead(call, config).includes(missingRead));
  });

  // No approval or refresh happened: the session config is untouched.
  assert.deepEqual(config, snapshot);
  assert.deepEqual(fake.manager.getConfig(), snapshot);
  assert.deepEqual(fake.configWrites, []);
});

test("the same exec protects a denyWrite target from the next command once it exists", async (t) => {
  const root = sandboxRoot(t);
  const target = join(root, "later-secret");

  const config = managerConfig(root, [target]);
  const snapshot = structuredClone(config);
  const fake = createFakeManager(config);
  const exec = createSandboxedBashOps(fake.manager, undefined, false).exec;

  await onPlatform("linux", async () => {
    await exec("true", root, { onData: () => {} });
    assert.equal(hasTarget(effectiveDenyWrite(fake.wrapCalls[0], config), "later-secret"), false);

    // A later command may create the file; the next execution must protect it.
    writeFileSync(target, "secret\n");
    await exec("true", root, { onData: () => {} });

    assert.equal(fake.wrapCalls.length, 2);
    assert.ok(effectiveDenyWrite(fake.wrapCalls[1], config).includes(target));
  });

  // Re-evaluated per command, never written back through the manager.
  assert.deepEqual(config, snapshot);
  assert.deepEqual(fake.configWrites, []);
});

test("exec keeps a missing denyWrite target on non-Linux platforms", async (t) => {
  const root = sandboxRoot(t);
  const missing = join(root, "missing-secret");

  const config = managerConfig(root, [missing]);
  const snapshot = structuredClone(config);
  const fake = createFakeManager(config);
  const exec = createSandboxedBashOps(fake.manager, undefined, false).exec;

  await onPlatform("darwin", async () => {
    const { exitCode } = await exec("true", root, { onData: () => {} });

    assert.equal(exitCode, 0);
    assert.equal(fake.wrapCalls.length, 1);
    assert.ok(hasTarget(effectiveDenyWrite(fake.wrapCalls[0], config), "missing-secret"));
  });

  assert.deepEqual(config, snapshot);
  assert.deepEqual(fake.configWrites, []);
});

test("exec drops a denyWrite target under a plain missing parent directory", async (t) => {
  const root = sandboxRoot(t);
  const missingParent = join(root, "missing-parent");
  const target = join(missingParent, "secret");

  const config = managerConfig(root, [target]);
  const snapshot = structuredClone(config);
  const fake = createFakeManager(config);
  const exec = createSandboxedBashOps(fake.manager, undefined, false).exec;

  await onPlatform("linux", async () => {
    const { exitCode } = await exec("true", root, { onData: () => {} });

    assert.equal(exitCode, 0);
    assert.equal(fake.wrapCalls.length, 1);
    assert.ok(fake.wrapCalls[0]?.customConfig, "exec must pass a per-command wrap override");
    const denyWrite = effectiveDenyWrite(fake.wrapCalls[0], config);
    // No placeholder can be bound below a parent directory that does not exist.
    assert.equal(hasTarget(denyWrite, "secret"), false, denyWrite.join(", "));

    // Creating the parent later protects the target again on the next command.
    mkdirSync(missingParent);
    writeFileSync(target, "secret\n");
    await exec("true", root, { onData: () => {} });

    assert.equal(fake.wrapCalls.length, 2);
    assert.ok(effectiveDenyWrite(fake.wrapCalls[1], config).includes(target));
  });

  assert.deepEqual(config, snapshot);
  assert.deepEqual(fake.configWrites, []);
});

test("exec keeps a denyWrite target under a broken parent symlink", async (t) => {
  const root = sandboxRoot(t);
  // The parent is a symlink to a directory that does not exist, so lstat on the
  // target resolves through it and reports ENOENT even though the rule is valid
  // as written: only the literal path itself being absent may be skipped.
  const brokenParent = join(root, "broken-parent");
  symlinkSync(join(root, "missing-directory"), brokenParent);
  const target = join(brokenParent, "secret");

  const config = managerConfig(root, [target]);
  const snapshot = structuredClone(config);
  const fake = createFakeManager(config);
  const exec = createSandboxedBashOps(fake.manager, undefined, false).exec;

  await onPlatform("linux", async () => {
    const { exitCode } = await exec("true", root, { onData: () => {} });

    assert.equal(exitCode, 0);
    assert.equal(fake.wrapCalls.length, 1);
    const denyWrite = effectiveDenyWrite(fake.wrapCalls[0], config);
    assert.ok(denyWrite.includes(target), denyWrite.join(", "));
  });

  assert.deepEqual(config, snapshot);
  assert.deepEqual(fake.configWrites, []);
});
