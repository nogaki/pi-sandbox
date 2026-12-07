import type { BashOperations } from "@earendil-works/pi-coding-agent";

/**
 * Layer the global `env` config over a user_bash result. That path has no
 * spawnHook and pi passes no env to `exec`, so the base is `process.env`.
 */
export function withSandboxEnv<T extends { operations: BashOperations }>(
  env: Record<string, string> | undefined,
  result: T,
): T {
  if (!env) return result;
  const { operations } = result;
  return {
    ...result,
    operations: {
      exec: (command, cwd, options) =>
        operations.exec(command, cwd, {
          ...options,
          env: { ...(options.env ?? process.env), ...env },
        }),
    },
  };
}
