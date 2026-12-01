import { randomUUID } from "node:crypto";

import { createSandboxManager, type NetworkHostPattern } from "@carderne/sandbox-runtime";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createBashToolDefinition,
  isToolCallEventType,
  SettingsManager,
  type BashToolDetails,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { paginateApprovals, paginateText } from "./approval-paging.ts";
import {
  addDomainToConfig,
  addReadPathToConfig,
  addWritePathToConfig,
  getConfigPaths,
  loadConfig,
  type SandboxConfig,
} from "./config.ts";
import {
  buildNetworkReviewPrompt,
  createNetworkApproval,
  type NetworkReviewRequest,
} from "./network-review.ts";
import {
  canonicalizePath,
  decideReadPolicy,
  domainIsAllowed,
  extractDomainsFromCommand,
  matchesPattern,
  resolveWritePermission,
} from "./policy.ts";
import {
  createSandboxedBashOps,
  initializeSandbox,
  updateSandboxConfig,
  resolveAllowances,
  buildRuntimeConfig,
  networkAutoBlocker,
  type SessionAllowances,
  supportsNodeEnvProxy,
  supportsSandboxPlatform,
  clearSessionAllowances,
} from "./sandbox-runtime.ts";
import {
  cancelPermissionPrompts,
  resetPermissionPrompts,
  formatSandboxConfiguration,
  formatSandboxStatus,
  type PermissionChoice,
  type PermissionRequestHooks,
  promptDomainBlock,
  promptReadBlock,
  showPermissionPrompt,
  promptWriteBlock,
  warnIfAllDomainsAllowed,
  warnIfLinuxUnenforcedGlobs,
} from "./ui.ts";
import {
  approveUnsandboxedApproval,
  consumeUnsandboxedApproval,
  refuseUnsandboxedApproval,
  requestUnsandboxedApproval,
  sameUnsandboxedRequest,
  type UnsandboxedApproval,
  type UnsandboxedApprovalRequest,
} from "./unsandboxed-approval.ts";

export default function (pi: ExtensionAPI) {
  const sandboxManager = createSandboxManager();
  pi.registerFlag("no-sandbox", {
    description: "Disable OS-level sandboxing for bash commands",
    type: "boolean",
    default: false,
  });

  // localBash supplies the tool metadata (name, description, params) via the spread
  // below. Its execute method is always overridden, and each invocation rebuilds the
  // bash tool against the session cwd, so this cwd is never used to run commands.
  const localBash = createBashToolDefinition(process.cwd());

  let sandboxEnabled = false;
  let sandboxInitialized = false;
  let projectTrusted = false;
  let networkApprovalMode: "auto" | "ask" | undefined;
  const allowances: SessionAllowances = { domains: [], readPaths: [], writePaths: [] };

  // The unsandboxed escape hatch keeps its own queue: a normal permission grant
  // never approves it, and each record is bound to one exact command and is
  // single-use. GCM is deliberately not involved.
  const unsandboxedApprovals = new Map<string, UnsandboxedApproval>();
  const UNSANDBOXED = "dangerouslyDisableSandbox";
  const UNSANDBOXED_APPROVAL_ID = "unsandboxedApprovalId";

  // Disabling the sandbox or ending the session closes open approval dialogs.
  let approvalDialogAbort = new AbortController();
  function abortApprovalDialogs(): void {
    approvalDialogAbort.abort();
    approvalDialogAbort = new AbortController();
  }
  const approvalDialogSignal = (ctx: ExtensionContext) =>
    AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), approvalDialogAbort.signal]);

  /** Escape C0/C1 bytes (except tab and newline) so a command cannot drive the terminal. */
  function visibleControlCharacters(text: string): string {
    return text.replace(
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
      (character) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
    );
  }

  const currentSessionId = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();

  function unsandboxedPolicyFailure(
    ctx: ExtensionContext,
    config: SandboxConfig,
    signal?: AbortSignal,
  ): string | undefined {
    if (signal?.aborted) return "aborted";
    if (!sandboxEnabled || !sandboxInitialized) return "sandbox unavailable";
    if (config.allowUnsandboxed !== true) return "disabled by the global sandbox policy";
    if (!ctx.hasUI) return "no approval dialog is available";
    return undefined;
  }

  function unsandboxedRequest(
    ctx: ExtensionContext,
    input: Record<string, unknown>,
  ): UnsandboxedApprovalRequest {
    const timeoutPresent = Object.hasOwn(input, "timeout");
    const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted });
    return {
      command: typeof input.command === "string" ? input.command : "",
      cwd: ctx.cwd,
      timeoutPresent,
      ...(timeoutPresent ? { timeout: input.timeout } : {}),
      sessionId: currentSessionId(ctx),
      shellPath: settings.getShellPath(),
      commandPrefix: settings.getShellCommandPrefix(),
    };
  }

  function unsandboxedRetryInput(record: UnsandboxedApproval) {
    return {
      command: record.request.command,
      ...(record.request.timeoutPresent ? { timeout: record.request.timeout } : {}),
      [UNSANDBOXED]: true,
      [UNSANDBOXED_APPROVAL_ID]: record.id,
    };
  }

  function unsandboxedDetail(request: UnsandboxedApprovalRequest): string {
    return visibleControlCharacters(
      JSON.stringify({
        command: request.command,
        cwd: request.cwd,
        timeout: request.timeoutPresent ? request.timeout : "<omitted>",
        shell: request.shellPath ?? "<default>",
        prefix: request.commandPrefix ?? "<none>",
      }),
    );
  }

  function unsandboxedFailure(reason: string) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Command not run: unsandboxed approval refused (${reason}).`,
        },
      ],
      details: { sandboxApproval: { version: 1, state: "refused" } } as unknown as BashToolDetails,
      isError: true,
    };
  }

  function unsandboxedPending(id: string, state: string) {
    return {
      content: [
        {
          type: "text" as const,
          text:
            `Command not run. Unsandboxed approval is ${state} (ID: ${id}). ` +
            "Use /sandbox approvals; other work can continue meanwhile.",
        },
      ],
      details: {
        sandboxApproval: { version: 1, state: "pending", id },
      } as unknown as BashToolDetails,
    };
  }

  // Automatic network review is scoped to this extension session. Grant caches
  // live inside one command execution, so re-running a command reviews it again.
  const networkReviewUsage = {
    reviewed: 0,
    allowed: 0,
    denied: 0,
    tokens: 0,
    cost: 0,
  };
  const NETWORK_REVIEW_CACHE_LIMIT = 256;
  const NETWORK_REVIEW_TIMEOUT_MS = 30_000;
  // Exact registered ids, grouped DeepSeek, Luna, Haiku. A model is usable only
  // when the registry lists this exact provider/id pair; a name is never enough.
  const REVIEW_MODELS = [
    { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" },
    { provider: "opencode-go", id: "deepseek-v4.1-flash" },
    { provider: "openai", id: "gpt-6-luna" },
    { provider: "openai-codex", id: "gpt-6-luna" },
    { provider: "opencode-go", id: "gpt-6-luna" },
    { provider: "anthropic", id: "claude-haiku-5-5" },
    { provider: "anthropic-api", id: "claude-haiku-5-5" },
    { provider: "opencode-go", id: "claude-haiku-5-5" },
  ] as const;

  // A session switch overrides the global mode without rewriting the config.
  const effectiveApprovalMode = (config: SandboxConfig) =>
    networkApprovalMode ?? config.network?.approvalMode ?? "ask";

  // Aborted whenever the mode changes, so a verdict from the previous mode can
  // neither approve egress nor be cached for a later connection.
  let networkModeChange = new AbortController();
  function setNetworkApprovalMode(mode: "auto" | "ask" | undefined): void {
    if (mode === networkApprovalMode) return;
    networkApprovalMode = mode;
    networkModeChange.abort();
    networkModeChange = new AbortController();
  }

  function reviewModel(ctx: ExtensionContext): ExtensionContext["model"] {
    const available = ctx.modelRegistry.getAvailable();
    for (const preferred of REVIEW_MODELS) {
      const model = available.find(
        (candidate) => candidate.provider === preferred.provider && candidate.id === preferred.id,
      );
      if (model) return model;
    }
    return ctx.model;
  }

  function createModelReview(
    ctx: ExtensionContext,
    model: NonNullable<ExtensionContext["model"]>,
    signal?: AbortSignal,
  ) {
    return async (request: NetworkReviewRequest) => {
      // Record the send attempt before the provider can fail or be cancelled,
      // with the exact provider and model id that receive the command. If the
      // audit fails, the throw fails the approval closed before anything is sent.
      pi.appendEntry("sandbox-network-review", {
        host: request.host,
        port: request.port,
        provider: model.provider,
        model: model.id,
      });
      // A cancelled command must also cancel a review that has not finished,
      // and one review may not hold a connection open for more than 30 seconds.
      const deadlineStartedMs = performance.now();
      const completeSignal = AbortSignal.any([
        ...(signal ? [signal] : []),
        ...(ctx.signal ? [ctx.signal] : []),
        AbortSignal.timeout(NETWORK_REVIEW_TIMEOUT_MS),
      ]);
      if (completeSignal.aborted) return undefined;
      // A provider may ignore the abort signal, so race the call against it and
      // discard a verdict or rejection that arrives after the abort.
      let onAbort = (): void => {};
      const aborted = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        completeSignal.addEventListener("abort", onAbort, { once: true });
      });
      const response = await Promise.race([
        ctx.modelRegistry
          .complete(
            model,
            {
              messages: [
                { role: "user", content: buildNetworkReviewPrompt(request), timestamp: Date.now() },
              ],
            },
            { maxTokens: 600, signal: completeSignal },
          )
          .catch(() => undefined),
        aborted,
      ]);
      completeSignal.removeEventListener("abort", onAbort);
      if (!response) return undefined;
      // A throttled timer may not have fired yet; the monotonic clock still
      // rejects a verdict that arrives after the deadline.
      if (performance.now() - deadlineStartedMs >= NETWORK_REVIEW_TIMEOUT_MS) return undefined;
      // Count what the provider reports for allowed and denied verdicts alike.
      networkReviewUsage.tokens += response.usage?.totalTokens ?? 0;
      networkReviewUsage.cost += response.usage?.cost?.total ?? 0;
      // A truncated or failed generation cannot prove a complete verdict.
      if (response.stopReason !== "stop") return undefined;
      return response.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
    };
  }

  function createAutoApproval(ctx: ExtensionContext, command: string, signal?: AbortSignal) {
    const modeSignal = networkModeChange.signal;
    const model = reviewModel(ctx);
    const approval = createNetworkApproval(
      command,
      model
        ? createModelReview(ctx, model, signal ? AbortSignal.any([signal, modeSignal]) : modeSignal)
        : async () => undefined,
    );
    // Cache repeat connections inside one command execution only. A later
    // execution of the same command must be reviewed again.
    const cache = new Map<string, boolean>();
    return async (destination: NetworkHostPattern) => {
      // A cancelled or finished command, or a switch to ask, must not start a
      // review or reuse a grant made under auto.
      if (signal?.aborted || modeSignal.aborted) return false;
      const { port } = destination;
      // The reviewer contract needs an exact port; a bare host is not enough.
      if (port === undefined) return false;
      const key = `${command}\u0000${destination.host}:${port}`;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;

      const allowed = await approval({ host: destination.host, port });
      // The command can end while the review runs, and the mode can switch; a
      // late verdict decides nothing and must not be cached either.
      if (signal?.aborted || modeSignal.aborted) return false;
      if (cache.size >= NETWORK_REVIEW_CACHE_LIMIT) cache.clear();
      cache.set(key, allowed);
      networkReviewUsage.reviewed += 1;
      if (allowed) networkReviewUsage.allowed += 1;
      else networkReviewUsage.denied += 1;
      try {
        pi.appendEntry("sandbox-network-review", {
          host: destination.host,
          port,
          decision: allowed ? "allowed" : "denied",
          provider: model?.provider,
          model: model?.id,
        });
      } catch {
        // Auditing must not turn a denial into a crash.
      }
      return allowed;
    };
  }

  const effectiveAllowances = (cwd: string) =>
    resolveAllowances(loadConfig(cwd, projectTrusted), allowances);
  const effectiveDomains = (cwd: string) => effectiveAllowances(cwd).domains;
  const effectiveReadPaths = (cwd: string) => effectiveAllowances(cwd).readPaths;
  const readPolicy = (path: string, cwd: string, config: SandboxConfig) =>
    decideReadPolicy(path, effectiveReadPaths(cwd), config.filesystem?.denyRead ?? [], cwd);
  const effectiveWritePaths = (cwd: string) => effectiveAllowances(cwd).writePaths;

  async function refreshSandbox(cwd: string): Promise<void> {
    if (!sandboxInitialized) return;
    try {
      updateSandboxConfig(sandboxManager, loadConfig(cwd, projectTrusted), allowances, cwd);
    } catch (error) {
      console.error(`Warning: Failed to update sandbox configuration: ${error}`);
    }
  }

  async function applyChoice(
    choice: Exclude<PermissionChoice, "abort">,
    kind: "domain" | "read" | "write",
    value: string,
    cwd: string,
  ): Promise<void> {
    const { globalPath, projectPath } = getConfigPaths(cwd);
    const target = choice === "project" ? projectPath : globalPath;

    try {
      if (kind === "domain") {
        if (!allowances.domains.includes(value)) allowances.domains.push(value);
        if (choice !== "session") addDomainToConfig(target, value);
      } else if (kind === "read") {
        if (!allowances.readPaths.includes(value)) allowances.readPaths.push(value);
        if (choice !== "session") addReadPathToConfig(target, value);
      } else {
        if (!allowances.writePaths.includes(value)) allowances.writePaths.push(value);
        if (choice !== "session") addWritePathToConfig(target, value);
      }
    } catch (error) {
      // The grant still applies for this session (allowances updated above);
      // only persistence failed. Surface it instead of wiping the config.
      console.error(`Warning: ${error instanceof Error ? error.message : error}`);
    }
    await refreshSandbox(cwd);
  }

  /** Re-check and save inside the prompt queue so one answer can cover later requests. */
  const promptHooks = (
    kind: "domain" | "read" | "write",
    target: string,
    cwd: string,
  ): PermissionRequestHooks => ({
    isAllowed: () =>
      kind === "domain"
        ? domainIsAllowed(target, effectiveDomains(cwd))
        : matchesPattern(
            target,
            kind === "read" ? effectiveReadPaths(cwd) : effectiveWritePaths(cwd),
            cwd,
          ),
    apply: (choice, value) => applyChoice(choice, kind, value, cwd),
  });

  function approvalLabel(record: UnsandboxedApproval, index: number): string {
    const preview = visibleControlCharacters(
      record.request.command.replace(/\s+/g, " ").slice(0, 40),
    );
    return `${index + 1}. ${record.id.slice(0, 8)} · ${record.state} · ${preview}`;
  }

  /**
   * Approve or refuse one pending record. "back" reopens the queue list;
   * "close" ends the flow (cancel, abort, forged answer, or a decision).
   */
  async function inspectUnsandboxedApproval(
    ctx: ExtensionCommandContext,
    record: UnsandboxedApproval,
  ): Promise<"back" | "close"> {
    const signal = approvalDialogSignal(ctx);
    // Small pages keep the forwarded detail inside a parent TUI screen.
    const pages = paginateText(unsandboxedDetail(record.request), 480);
    const back = "Back";
    const previous = "← Previous page";
    const next = "Next page →";
    const approve = "Approve exact retry";
    const refuse = "Refuse";
    let page = 0;

    while (true) {
      const state = record.state;
      const last = page === pages.length - 1;
      const actionable = last && (state === "pending" || state === "approved");
      const options = [
        back,
        ...(page > 0 ? [previous] : []),
        ...(last ? [] : [next]),
        ...(actionable ? [approve, refuse] : []),
      ];
      const action = await ctx.ui.select(
        `⚠ Unsandboxed approval ${record.id.slice(0, 8)} (${state}, page ${page + 1}/${pages.length})\n${pages[page]}`,
        options,
        { signal },
      );
      // Cancel, abort, or an answer this page never offered grants nothing and
      // must close the flow instead of reopening a list the user already left.
      if (signal.aborted || action === undefined || !options.includes(action)) return "close";
      if (action === back) return "back";
      // The queue can change while a dialog is open; re-check before acting.
      if (unsandboxedApprovals.get(record.id) !== record || record.state !== state) return "close";
      if (action === next) {
        page++;
        continue;
      }
      if (action === previous) {
        page--;
        continue;
      }
      if (action === refuse) {
        refuseUnsandboxedApproval(unsandboxedApprovals, record.id);
        ctx.ui.notify(`Unsandboxed approval ${record.id} refused.`, "info");
        return "close";
      }
      if (action === approve && record.state !== "pending") {
        ctx.ui.notify(
          `Unsandboxed approval ${record.id.slice(0, 8)} is already approved; retry the command to use it.`,
          "info",
        );
        return "close";
      }
      if (action !== approve) return "close";

      // Selecting approve is the explicit approval; no second dialog.
      if (signal.aborted) return "close";

      const failure = unsandboxedPolicyFailure(ctx, loadConfig(ctx.cwd, projectTrusted), signal);
      if (failure) {
        ctx.ui.notify(`Sandbox approval not granted: ${failure}.`, "warning");
        return "close";
      }
      if (unsandboxedApprovals.get(record.id) !== record || record.state !== "pending")
        return "close";
      if (!approveUnsandboxedApproval(unsandboxedApprovals, record.id, record.request))
        return "close";

      const retry = unsandboxedRetryInput(record);
      try {
        pi.sendMessage(
          {
            customType: "sandbox-unsandboxed-approval",
            content:
              "The user approved one exact unsandboxed bash retry. " +
              `Call bash with exactly these arguments: ${JSON.stringify(retry)}`,
            display: true,
            details: retry,
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
      } catch {
        // Keep the approved record so the human can retry or refuse it later.
        ctx.ui.notify(`Approval retained (${record.id}); retry notification failed.`, "warning");
      }
      return "close";
    }
  }

  async function manageUnsandboxedApprovals(ctx: ExtensionCommandContext): Promise<void> {
    if (!ctx.hasUI) {
      ctx.ui.notify("Unsandboxed approvals need a dialog-capable UI.", "warning");
      return;
    }
    const records = [...unsandboxedApprovals.values()]
      .filter((record) => record.state === "pending" || record.state === "approved")
      .sort((a, b) => Number(a.state !== "pending") - Number(b.state !== "pending"));
    if (records.length === 0) {
      ctx.ui.notify("No unsandboxed approvals are pending.", "info");
      return;
    }

    const pageSize = 5;
    const back = "Back";
    const previous = "← Previous page";
    const next = "Next page →";
    let page = 0;
    while (true) {
      const view = paginateApprovals(records, page, pageSize);
      page = view.page;
      const labels = view.items.map((record, index) =>
        approvalLabel(record, view.page * pageSize + index),
      );
      const options = [
        ...labels,
        ...(view.page > 0 ? [previous] : []),
        ...(view.page < view.pageCount - 1 ? [next] : []),
        back,
      ];
      const signal = approvalDialogSignal(ctx);
      if (signal.aborted) return;
      const picked = await ctx.ui.select(
        `Unsandboxed approvals (page ${view.page + 1}/${view.pageCount})`,
        options,
        { signal },
      );
      if (signal.aborted || picked === undefined || picked === back) return;
      // A forged answer is not an option: close rather than reopen the list.
      if (!options.includes(picked)) return;
      if (picked === next) {
        page++;
        continue;
      }
      if (picked === previous) {
        page--;
        continue;
      }
      const record = view.items[labels.indexOf(picked)];
      if (!record || unsandboxedApprovals.get(record.id) !== record) continue;
      if ((await inspectUnsandboxedApproval(ctx, record)) === "close") return;
    }
  }

  function updateStatus(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
    config: ReturnType<typeof loadConfig>,
  ) {
    ctx.ui.setStatus("sandbox", ctx.ui.theme.fg("accent", formatSandboxStatus(config)));
  }

  async function enableSandbox(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
    setProxyEnvironment: boolean,
  ): Promise<boolean> {
    if (sandboxEnabled) {
      ctx.ui.notify("Sandbox is already enabled", "info");
      return false;
    }

    const config = loadConfig(ctx.cwd, projectTrusted);
    const platform = process.platform;
    if (!supportsSandboxPlatform(platform)) {
      ctx.ui.notify(`Sandbox not supported on ${platform}`, "warning");
      return false;
    }

    try {
      await initializeSandbox(sandboxManager, config, allowances, ctx.cwd);
      if (setProxyEnvironment && supportsNodeEnvProxy(process.versions.node)) {
        process.env.NODE_USE_ENV_PROXY ??= "1";
      }
      resetPermissionPrompts(pi);
      sandboxEnabled = true;
      sandboxInitialized = true;
      warnIfAllDomainsAllowed(ctx, config);
      warnIfLinuxUnenforcedGlobs(ctx, config);
      updateStatus(ctx, config);
      return true;
    } catch (error) {
      sandboxEnabled = false;
      ctx.ui.notify(
        `Sandbox initialization failed: ${error instanceof Error ? error.message : error}`,
        "error",
      );
      return false;
    }
  }

  async function disableSandbox(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
  ): Promise<boolean> {
    if (!sandboxEnabled) {
      ctx.ui.notify("Sandbox is already disabled", "info");
      return false;
    }

    cancelPermissionPrompts(pi);
    // Revoking approvals and closing dialogs must not wait for the reset.
    unsandboxedApprovals.clear();
    abortApprovalDialogs();
    const wasInitialized = sandboxInitialized;
    sandboxEnabled = false;
    sandboxInitialized = false;
    clearSessionAllowances(allowances);
    if (wasInitialized) {
      try {
        await sandboxManager.reset();
      } catch {
        // Ignore cleanup errors.
      }
    }
    ctx.ui.setStatus("sandbox", "");
    return true;
  }

  async function toggleSandbox(ctx: Parameters<typeof warnIfAllDomainsAllowed>[0]): Promise<void> {
    if (sandboxEnabled) {
      if (await disableSandbox(ctx)) ctx.ui.notify("Sandbox disabled", "info");
      return;
    }
    if (await enableSandbox(ctx, false)) ctx.ui.notify("Sandbox enabled", "info");
  }

  async function requestAccess({
    kind,
    target,
    ctx,
    reason,
    signal,
    skipIfAllowed = false,
  }: {
    kind: "domain" | "read" | "write";
    target: string;
    ctx: Parameters<typeof showPermissionPrompt>[1];
    reason?: string;
    signal?: AbortSignal;
    skipIfAllowed?: boolean;
  }) {
    const hooks = promptHooks(kind, target, ctx.cwd);
    const config = loadConfig(ctx.cwd, projectTrusted);
    const configKey =
      kind === "domain" ? "allowedDomains" : kind === "read" ? "allowRead" : "allowWrite";
    const title = `Add ${target} to ${configKey}?`;
    const choice = await showPermissionPrompt(
      pi,
      ctx,
      reason ? `${title}\nReason: ${reason}` : title,
      target,
      (value) => {
        if (!value) return "Rule cannot be empty.";
        const matches =
          kind === "domain"
            ? domainIsAllowed(target, [value])
            : matchesPattern(target, [value], ctx.cwd);
        return matches ? null : `Rule must match "${target}".`;
      },
      config.permissionPromptTimeoutSeconds,
      skipIfAllowed ? hooks : { apply: hooks.apply },
    );
    if (signal?.aborted) throw new Error("Access request cancelled.");
    return choice;
  }

  function registerAccessTools() {
    pi.registerTool({
      name: "sandbox_status",
      label: "Sandbox status",
      description:
        "Inspect sandbox enabled state, effective allow and deny rules, and session-only grants. " +
        "Relative filesystem rules are resolved against cwd. Write access also grants read access. " +
        "denyWrite and deniedDomains override allows; for reads, the more specific of allowRead and denyRead wins.",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        const config = loadConfig(ctx.cwd, projectTrusted);
        const effective = resolveAllowances(config, allowances);
        const status = {
          enabled: sandboxEnabled,
          cwd: ctx.cwd,
          network: {
            disabled: config.network?.disabled ?? false,
            approvalMode: effectiveApprovalMode(config),
            reviewUsage: {
              ...networkReviewUsage,
              cost: Number(networkReviewUsage.cost.toFixed(4)),
            },
            allowedDomains: effective.domains,
            deniedDomains: config.network?.deniedDomains ?? [],
          },
          filesystem: {
            disabled: config.filesystem?.disabled ?? false,
            allowRead: effective.readPaths,
            allowWrite: effective.writePaths,
            denyRead: config.filesystem?.denyRead ?? [],
            denyWrite: config.filesystem?.denyWrite ?? [],
          },
          sessionGrants: {
            domains: [...allowances.domains],
            readPaths: [...allowances.readPaths],
            writePaths: [...allowances.writePaths],
          },
        };
        return {
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
          details: status,
        };
      },
    });
    pi.registerTool({
      name: "sandbox_request_access",
      label: "Request sandbox access",
      description:
        "Request user approval for read or write access to a path, or network access to a domain. " +
        "Use sandbox_status to inspect current permissions. Already-allowed access does not prompt.",
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("domain")]),
        target: Type.String({ minLength: 1, description: "Filesystem path or domain hostname" }),
        reason: Type.String({ minLength: 1, description: "Why this access is needed" }),
      }),
      async execute(_id, { kind, target: input, reason }, signal, _onUpdate, ctx) {
        if (!input.trim() || !reason.trim())
          throw new Error("Target and reason must not be empty.");
        if (signal?.aborted) throw new Error("Access request cancelled.");
        const target = kind === "domain" ? input.trim() : canonicalizePath(input, ctx.cwd);
        const config = loadConfig(ctx.cwd, projectTrusted);
        if (
          (kind === "read" && readPolicy(target, ctx.cwd, config) === "deny") ||
          (kind === "write" &&
            matchesPattern(target, config.filesystem?.denyWrite ?? [], ctx.cwd)) ||
          (kind === "domain" &&
            !config.network?.disabled &&
            domainIsAllowed(target, config.network?.deniedDomains ?? []))
        ) {
          throw new Error(`Sandbox: ${kind} access to "${target}" is explicitly denied.`);
        }
        const effective = resolveAllowances(config, allowances);
        const alreadyAllowed =
          kind === "domain"
            ? Boolean(config.network?.disabled) || domainIsAllowed(target, effective.domains)
            : matchesPattern(
                target,
                kind === "read" ? effective.readPaths : effective.writePaths,
                ctx.cwd,
              );
        const alreadyAllowedResult = {
          content: [
            {
              type: "text" as const,
              text: `Access already allowed: ${kind} ${JSON.stringify(target)}.`,
            },
          ],
          details: { kind, target, alreadyAllowed: true },
        };
        if (alreadyAllowed) return alreadyAllowedResult;
        if (!ctx.hasUI) throw new Error("Sandbox access requests require an approval UI.");
        const choice = await requestAccess({
          kind,
          target,
          ctx,
          reason,
          signal,
          skipIfAllowed: true,
        });
        if (choice.action === "allowed") return alreadyAllowedResult;
        if (choice.action === "abort")
          throw new Error(`Sandbox access request denied for "${target}".`);
        return {
          content: [
            {
              type: "text",
              text:
                `Access approved: ${kind} ${JSON.stringify(target)}.\n` +
                `Rule: ${JSON.stringify(choice.value)}\nScope: ${choice.action}`,
            },
          ],
          details: { kind, target, rule: choice.value, scope: choice.action },
        };
      },
    });
  }

  const bashParameterProperties = (
    localBash.parameters as unknown as { properties?: Record<string, unknown> }
  ).properties;
  const sandboxedBashParameters = {
    ...(localBash.parameters as unknown as Record<string, unknown>),
    properties: {
      ...bashParameterProperties,
      [UNSANDBOXED]: Type.Boolean({
        description:
          "Run this one command on the host instead of in the sandbox, after explicit user confirmation. " +
          "No filesystem, network, or socket isolation applies and self-protection is not enforced. " +
          "Requires allowUnsandboxed in the trusted global sandbox config; prefer a normal sandboxed command.",
      }),
      [UNSANDBOXED_APPROVAL_ID]: Type.String({
        description:
          "Retry one exact approved command after the human approved it through /sandbox approvals.",
      }),
    },
  } as unknown as typeof localBash.parameters;

  pi.registerTool({
    ...localBash,
    label: "bash (sandboxed)",
    parameters: sandboxedBashParameters,
    // A command is attacker-controlled text: escape control bytes before the
    // stock renderer writes it to the terminal.
    renderCall(args, theme, context) {
      const command = (args as { command?: unknown } | undefined)?.command;
      const safeArgs =
        typeof command === "string"
          ? { ...(args as Record<string, unknown>), command: visibleControlCharacters(command) }
          : args;
      return localBash.renderCall?.(safeArgs as never, theme, context as never) as never;
    },
    async execute(id, params, signal, onUpdate, ctx) {
      const input = params as Record<string, unknown>;
      const approvalId = input[UNSANDBOXED_APPROVAL_ID];
      const requested = input[UNSANDBOXED] === true;
      const {
        [UNSANDBOXED]: _unsandboxed,
        [UNSANDBOXED_APPROVAL_ID]: _approvalId,
        ...commandInput
      } = input;

      const runCommand = (
        runInput: Record<string, unknown>,
        unsandboxed = false,
        approvedPlan?: UnsandboxedApprovalRequest,
      ) => {
        const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted });
        const userShellPath = settings.getShellPath();
        // An approved retry runs the plan the user saw, never a later one.
        const base = approvedPlan
          ? { commandPrefix: approvedPlan.commandPrefix, shellPath: approvedPlan.shellPath }
          : { commandPrefix: settings.getShellCommandPrefix(), shellPath: userShellPath };
        // The escape hatch never initializes, wraps, or updates the sandbox; it
        // simply runs the same bash tool without sandbox operations.
        if (unsandboxed || !sandboxEnabled || !sandboxInitialized) {
          return createBashToolDefinition(ctx.cwd, base).execute(
            id,
            runInput as typeof params,
            signal,
            onUpdate,
            ctx,
          );
        }

        const config = loadConfig(ctx.cwd, projectTrusted);
        const autoNetwork =
          effectiveApprovalMode(config) === "auto" && config.network?.disabled !== true;
        if (autoNetwork) {
          // An explicit failure is better than silently running under a policy
          // the user did not choose, or claiming isolation we cannot verify.
          const blocker = networkAutoBlocker(config, sandboxManager.checkDependencies());
          if (blocker) throw new Error(blocker);
        }
        return createBashToolDefinition(ctx.cwd, {
          ...base,
          operations: createSandboxedBashOps(
            sandboxManager,
            userShellPath,
            config.network?.sshProxy !== false,
            autoNetwork
              ? {
                  runtimeConfig: buildRuntimeConfig(config, allowances, process.platform, ctx.cwd),
                  createApproval: (command, reviewSignal) =>
                    createAutoApproval(ctx, command, reviewSignal),
                }
              : undefined,
          ),
        }).execute(id, runInput as typeof params, signal, onUpdate, ctx);
      };

      try {
        if (approvalId !== undefined) {
          if (!requested || typeof approvalId !== "string") {
            return unsandboxedFailure("invalid approval id");
          }
          const failure = unsandboxedPolicyFailure(
            ctx,
            loadConfig(ctx.cwd, projectTrusted),
            signal,
          );
          if (failure) return unsandboxedFailure(failure);
          // The approved record is the execution-plan snapshot: a settings
          // change after approval must not swap the shell or prefix. Only the
          // user-supplied command, cwd, timeout, and session must still match.
          const approved = unsandboxedApprovals.get(approvalId)?.request;
          const request = unsandboxedRequest(ctx, commandInput);
          if (
            !approved ||
            !sameUnsandboxedRequest(
              { ...approved, shellPath: request.shellPath, commandPrefix: request.commandPrefix },
              request,
            )
          ) {
            return unsandboxedFailure("unknown, unapproved, or mismatched request");
          }
          // Consume before the first await so a concurrent retry cannot reuse it.
          if (!consumeUnsandboxedApproval(unsandboxedApprovals, approvalId, approved)) {
            return unsandboxedFailure("unknown, unapproved, or mismatched request");
          }
          try {
            return await runCommand(commandInput, true, approved);
          } finally {
            unsandboxedApprovals.delete(approvalId);
          }
        }

        if (requested) {
          const failure = unsandboxedPolicyFailure(
            ctx,
            loadConfig(ctx.cwd, projectTrusted),
            signal,
          );
          if (failure) return unsandboxedFailure(failure);
          const request = unsandboxedRequest(ctx, commandInput);
          const existing = [...unsandboxedApprovals.values()].find(
            (record) =>
              record.state === "pending" && sameUnsandboxedRequest(record.request, request),
          );
          const record =
            existing ?? requestUnsandboxedApproval(unsandboxedApprovals, randomUUID(), request);
          return unsandboxedPending(record.id, record.state);
        }

        return await runCommand(commandInput);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("Operation not permitted")) {
          throw error;
        }
        return {
          content: [
            {
              type: "text",
              text: `Error: Command failed with OS-level sandbox restriction: ${error.message}`,
            },
          ],
          details: {},
        };
      }
    },
  });

  pi.on("user_bash", async (event, ctx) => {
    if (!sandboxEnabled || !sandboxInitialized) return;

    const userShellPath = SettingsManager.create(ctx.cwd, undefined, {
      projectTrusted,
    }).getShellPath();
    const config = loadConfig(ctx.cwd, projectTrusted);
    if (config.sandboxUserShell === false) return;
    if (!config.network?.disabled) {
      for (const domain of extractDomainsFromCommand(event.command)) {
        if (!domainIsAllowed(domain, effectiveDomains(ctx.cwd))) {
          const choice = await promptDomainBlock(
            pi,
            ctx,
            domain,
            config.permissionPromptTimeoutSeconds,
            promptHooks("domain", domain, ctx.cwd),
          );
          if (choice.action === "abort") {
            return {
              result: {
                output: `Blocked: "${domain}" is not in allowedDomains. Use /sandbox to review your config.`,
                exitCode: 1,
                cancelled: false,
                truncated: false,
              },
            };
          }
        }
      }
    }
    return {
      operations: createSandboxedBashOps(
        sandboxManager,
        userShellPath,
        loadConfig(ctx.cwd, projectTrusted).network?.sshProxy !== false,
      ),
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!sandboxEnabled) return;
    // An unsandboxed command is decided by its own approval queue, not by the
    // sandboxed network precheck.
    if (isToolCallEventType("bash", event)) {
      const unsandboxedInput = event.input as Record<string, unknown>;
      if (
        unsandboxedInput[UNSANDBOXED] === true ||
        unsandboxedInput[UNSANDBOXED_APPROVAL_ID] !== undefined
      ) {
        return;
      }
    }
    const config = loadConfig(ctx.cwd, projectTrusted);
    if (!config.enabled) return;
    const { projectPath, globalPath } = getConfigPaths(ctx.cwd);
    // In auto mode, destinations that no rule covers are reviewed per
    // connection by the dedicated per-command sandbox instead of prompting here.
    const autoNetwork =
      sandboxInitialized && !config.network?.disabled && effectiveApprovalMode(config) === "auto";

    if (sandboxInitialized && !config.network?.disabled && isToolCallEventType("bash", event)) {
      for (const domain of extractDomainsFromCommand(event.input.command)) {
        if (!domainIsAllowed(domain, effectiveDomains(ctx.cwd))) {
          if (autoNetwork) continue;
          const choice = await promptDomainBlock(
            pi,
            ctx,
            domain,
            config.permissionPromptTimeoutSeconds,
            promptHooks("domain", domain, ctx.cwd),
          );
          if (choice.action === "abort") {
            return {
              block: true,
              reason: `Network access to "${domain}" is blocked (not in allowedDomains).`,
            };
          }
        }
      }
    }

    if (isToolCallEventType("read", event) || isToolCallEventType("edit", event)) {
      // edit returns file content to the model, so it needs read access too.
      const path = canonicalizePath((event.input as { path: string }).path, ctx.cwd);
      const readPermission = readPolicy(path, ctx.cwd, config);
      if (readPermission === "deny") {
        return {
          block: true,
          reason:
            `Sandbox: read access denied for "${path}" (in denyRead). ` +
            `To change this, edit denyRead in:\n  ${projectPath}\n  ${globalPath}`,
        };
      }
      if (readPermission === "prompt" && isToolCallEventType("read", event)) {
        const choice = await promptReadBlock(
          pi,
          ctx,
          path,
          config.permissionPromptTimeoutSeconds,
          promptHooks("read", path, ctx.cwd),
        );
        if (choice.action === "abort") {
          return { block: true, reason: `Sandbox: read access denied for "${path}"` };
        }
        return;
      }
    }

    if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
      const path = canonicalizePath((event.input as { path: string }).path, ctx.cwd);
      const writePermission = await resolveWritePermission({
        path,
        allowWrite: effectiveWritePaths(ctx.cwd),
        denyWrite: config.filesystem?.denyWrite ?? [],
        baseCwd: ctx.cwd,
        prompt: (path) =>
          promptWriteBlock(
            pi,
            ctx,
            path,
            config.permissionPromptTimeoutSeconds,
            promptHooks("write", path, ctx.cwd),
          ),
      });
      if (writePermission.action === "deny") {
        return {
          block: true,
          reason:
            `Sandbox: write access denied for "${path}" (in denyWrite). ` +
            `To change this, edit denyWrite in:\n  ${projectPath}\n  ${globalPath}`,
        };
      }
      if (writePermission.action === "abort") {
        return {
          block: true,
          reason: `Sandbox: write access denied for "${path}" (not in allowWrite)`,
        };
      }
      if (writePermission.action === "granted") {
        return;
      }
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    networkReviewUsage.reviewed = 0;
    networkReviewUsage.allowed = 0;
    networkReviewUsage.denied = 0;
    networkReviewUsage.tokens = 0;
    networkReviewUsage.cost = 0;
    unsandboxedApprovals.clear();
    abortApprovalDialogs();
    projectTrusted = ctx.isProjectTrusted();
    setNetworkApprovalMode(loadConfig(ctx.cwd, projectTrusted).network?.approvalMode ?? "ask");
    if (loadConfig(ctx.cwd, projectTrusted).enableAccessRequestTool === true) {
      registerAccessTools();
    }
    if (pi.getFlag("no-sandbox") as boolean) {
      sandboxEnabled = false;
      ctx.ui.notify("Sandbox disabled via --no-sandbox", "warning");
      return;
    }
    if (!loadConfig(ctx.cwd, projectTrusted).enabled) {
      sandboxEnabled = false;
      ctx.ui.notify("Sandbox disabled via config", "info");
      return;
    }
    await enableSandbox(ctx, true);
  });

  pi.on("session_before_switch", async () => {
    // The switch can still be cancelled after this handler returns, so keep the
    // session mode override until the session actually ends (session_shutdown).
    unsandboxedApprovals.clear();
    abortApprovalDialogs();
  });

  pi.on("session_shutdown", async () => {
    setNetworkApprovalMode(undefined);
    unsandboxedApprovals.clear();
    abortApprovalDialogs();
    cancelPermissionPrompts(pi);
    if (!sandboxInitialized) return;
    try {
      await sandboxManager.reset();
    } catch {
      // Ignore cleanup errors.
    }
  });

  pi.registerShortcut(Key.alt("s"), {
    description: "Toggle sandbox on/off for this session",
    handler: toggleSandbox,
  });

  pi.registerCommand("sandbox-enable", {
    description: "Enable the sandbox for this session",
    handler: async (_args, ctx) => {
      if (await enableSandbox(ctx, false)) ctx.ui.notify("Sandbox enabled", "info");
    },
  });

  pi.registerCommand("sandbox-disable", {
    description: "Disable the sandbox for this session",
    handler: async (_args, ctx) => {
      if (await disableSandbox(ctx)) ctx.ui.notify("Sandbox disabled", "info");
    },
  });

  pi.registerCommand("sandbox-allow", {
    description: "Prompt to allow a domain or read/write access to a file path",
    handler: async (args, ctx) => {
      const [kind, ...targetParts] = args.trim().split(/\s+/);
      const targetArg = targetParts.join(" ");

      if ((kind !== "domain" && kind !== "read" && kind !== "write") || !targetArg) {
        ctx.ui.notify("Usage: /sandbox-allow <domain|read|write> <domain-or-path>", "error");
        return;
      }

      const target = kind === "domain" ? targetArg : canonicalizePath(targetArg, ctx.cwd);
      const configKey =
        kind === "domain" ? "allowedDomains" : kind === "read" ? "allowRead" : "allowWrite";
      const choice = await requestAccess({ kind, target, ctx });
      if (choice.action === "abort") {
        ctx.ui.notify("Allow cancelled", "info");
        return;
      }

      ctx.ui.notify(`Added ${choice.value} to ${configKey}`, "info");
    },
  });

  pi.registerCommand("sandbox", {
    description: "Show sandbox configuration or manage unsandboxed approvals",
    handler: async (args, ctx) => {
      const [subcommand, mode] = args.trim().split(/\s+/);
      if (subcommand === "network") {
        if (mode !== "auto" && mode !== "ask") {
          ctx.ui.notify("Usage: /sandbox network auto|ask", "error");
          return;
        }
        setNetworkApprovalMode(mode);
        ctx.ui.notify(`Network review mode: ${mode}`, "info");
        return;
      }
      if (subcommand === "status") {
        ctx.ui.notify(
          [
            `Network review mode: ${effectiveApprovalMode(loadConfig(ctx.cwd, projectTrusted))}`,
            `Review usage: reviewed ${networkReviewUsage.reviewed}, ` +
              `allowed ${networkReviewUsage.allowed}, denied ${networkReviewUsage.denied}, ` +
              `tokens ${networkReviewUsage.tokens.toLocaleString("en-US")}, ` +
              `cost ${networkReviewUsage.cost.toFixed(4)}`,
          ].join("\n"),
          "info",
        );
        return;
      }
      if (args.trim() === "approvals") {
        await manageUnsandboxedApprovals(ctx);
        return;
      }
      if (!sandboxEnabled) {
        ctx.ui.notify("Sandbox is disabled", "info");
        return;
      }
      ctx.ui.notify(
        formatSandboxConfiguration(
          loadConfig(ctx.cwd, projectTrusted),
          getConfigPaths(ctx.cwd),
          allowances,
        ),
        "info",
      );
    },
  });
}
