/**
 * A long permission title is paged in both hosts: the TUI component pages in
 * place and the non-TUI select dialog pages through options. Short titles and
 * each host's existing path stay unchanged.
 */
import test from "node:test";

import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { showPermissionPrompt } from "../src/ui.ts";

const HEAD = `HEAD-${"h".repeat(40)}`;
const TAIL = `${"T".repeat(60)}-END`;
const LONG_TITLE = `${HEAD}-${"x".repeat(6000)}-${TAIL}`;
const PAGE_INDICATOR = /\b(?:page\s*)?\d+\s*(?:\/|of)\s*\d+\b/i;

type Component = {
  render(width: number): string[];
  handleInput(data: string): void;
  dispose?(): void;
};

function fakeApi() {
  return { events: { emit: () => undefined } } as unknown as ExtensionAPI;
}

/** A TUI host: custom component for the prompt, select must not be used. */
function tuiRig() {
  let component: Component | undefined;
  let selectCalls = 0;
  const ctx = {
    cwd: "/workspace",
    hasUI: true,
    mode: "tui",
    ui: {
      custom(factory: (...args: unknown[]) => Component) {
        return new Promise((resolve) => {
          component = factory(
            { requestRender: () => undefined },
            {
              fg: (_color: string, text: string) => text,
              bold: (text: string) => text,
            },
            {},
            (result: unknown) => resolve(result),
          );
        });
      },
      select() {
        selectCalls += 1;
        return Promise.resolve(undefined);
      },
    },
  } as unknown as ExtensionContext;
  return {
    ctx,
    component: () => component,
    selectCalls: () => selectCalls,
  };
}

interface RpcDialog {
  title: string;
  options: string[];
  timeout: number | undefined;
  signal: AbortSignal | undefined;
  blockedKind: string | undefined;
}

/** A non-TUI host that walks to the last page, then allows for the session. */
function rpcRig() {
  const selects: RpcDialog[] = [];
  let customCalls = 0;
  const ctx = {
    cwd: "/workspace",
    hasUI: true,
    mode: "rpc",
    ui: {
      custom() {
        customCalls += 1;
        throw new Error("non-TUI hosts must not render custom components");
      },
      select(
        title: string,
        options: string[],
        opts?: { timeout?: number; signal?: AbortSignal; blockedKind?: string },
      ) {
        selects.push({
          title,
          options: [...options],
          timeout: opts?.timeout,
          signal: opts?.signal,
          blockedKind: opts?.blockedKind,
        });
        const next = options.find((option) => /next|more/i.test(option));
        return Promise.resolve(
          next ?? options.find((option) => option.startsWith("Allow for this session only")),
        );
      },
    },
  } as unknown as ExtensionContext;
  return { ctx, selects, customCalls: () => customCalls };
}

test(
  "a long TUI permission title is paged and the tail stays reachable",
  { timeout: 10_000 },
  async (t) => {
    const rig = tuiRig();
    const prompt = showPermissionPrompt(
      fakeApi(),
      rig.ctx,
      LONG_TITLE,
      "example.test",
      () => null,
      30,
    );
    await setImmediate();
    const component = rig.component();
    assert.ok(component, "the TUI prompt custom component must be rendered");
    // On an assertion failure the prompt is still open; dispose clears its timer.
    t.after(() => component.dispose?.());
    assert.equal(rig.selectCalls(), 0, "the TUI prompt must keep using its custom component");

    const width = 60;
    // A title page wraps at the render width, so the sentinel tail is split over
    // consecutive lines. Every line must still fit the width; the title check
    // unwraps the page's title lines so the split tail is verified contiguously.
    const renderPage = () => {
      const lines = component.render(width);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `a rendered line must fit the width: ${line}`);
      }
      const indicatorLine = lines.findIndex((line) => PAGE_INDICATOR.test(line));
      return {
        text: lines.join("\n"),
        title: (indicatorLine === -1 ? lines : lines.slice(0, indicatorLine)).join(""),
      };
    };

    const first = renderPage();
    assert.ok(first.title.includes(HEAD), "the first page must show the start of the title");
    assert.match(first.text, PAGE_INDICATOR, "a paged title must show its page number");
    assert.ok(
      !first.title.includes(TAIL),
      "the first page must not render the whole oversized title in one screen",
    );

    // Right arrow and page down are both reasonable paging keys; at least one
    // must reveal the rest of the title. handleInput() matches raw terminal
    // sequences, not the symbolic Key.right / Key.pageDown identifiers.
    const keys = ["\x1b[C", "\x1b[6~"];
    let reachedTail = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      component.handleInput(keys[attempt % keys.length]!);
      if (renderPage().title.includes(TAIL)) {
        reachedTail = true;
        break;
      }
    }
    assert.ok(reachedTail, "paging must eventually show the tail of the title");

    component.handleInput("s");
    assert.deepEqual(await prompt, { action: "session", value: "example.test" });
  },
);

test(
  "a short TUI permission title keeps the existing single-screen prompt",
  { timeout: 10_000 },
  async (t) => {
    const rig = tuiRig();
    const prompt = showPermissionPrompt(
      fakeApi(),
      rig.ctx,
      "Blocked",
      "example.test",
      () => null,
      30,
    );
    await setImmediate();
    const component = rig.component();
    assert.ok(component);
    t.after(() => component.dispose?.());

    const shown = component.render(80).join("\n");
    assert.match(shown, /Blocked/);
    assert.match(shown, /Allow for this session only/);
    assert.doesNotMatch(
      shown,
      /page\s*\d+\s*(?:\/|of)\s*\d+/i,
      "a short title must stay on one page",
    );

    component.handleInput("s");
    assert.deepEqual(await prompt, { action: "session", value: "example.test" });
  },
);

test(
  "a long non-TUI permission title is paged without changing answers",
  { timeout: 10_000 },
  async () => {
    const rig = rpcRig();
    const prompt = showPermissionPrompt(
      fakeApi(),
      rig.ctx,
      LONG_TITLE,
      "example.test",
      () => null,
      30,
    );
    assert.deepEqual(await prompt, { action: "session", value: "example.test" });
    assert.equal(rig.customCalls(), 0, "non-TUI hosts must keep using select dialogs");
    assert.ok(rig.selects.length > 1, "an oversized title must take more than one dialog page");

    for (const dialog of rig.selects) {
      assert.ok(
        Array.from(dialog.title).length <= 2500,
        `a dialog page must stay bounded: ${Array.from(dialog.title).length} characters`,
      );
      assert.match(dialog.title, PAGE_INDICATOR, "each page must name its position");
      assert.equal(dialog.timeout, 30_000, "every page must keep the prompt timeout");
      assert.equal(dialog.blockedKind, "permission", "every page must stay a permission prompt");
      assert.ok(dialog.signal && !dialog.signal.aborted, "every page must keep the abort signal");
    }

    assert.ok(rig.selects[0]!.title.includes(HEAD), "the first page must show the title start");
    assert.ok(rig.selects.at(-1)!.title.includes(TAIL), "the last page must show the title tail");
    const lastOptions = rig.selects.at(-1)!.options;
    assert.ok(lastOptions.some((option) => option.startsWith("Allow for this session only")));
    assert.ok(lastOptions.some((option) => option.startsWith("Abort")));
  },
);

test(
  "a short non-TUI permission title keeps the existing dialog",
  { timeout: 10_000 },
  async () => {
    const rig = rpcRig();
    const prompt = showPermissionPrompt(
      fakeApi(),
      rig.ctx,
      "Blocked",
      "example.test",
      () => null,
      30,
    );
    assert.deepEqual(await prompt, { action: "session", value: "example.test" });
    assert.equal(rig.selects.length, 1);
    assert.equal(rig.selects[0]!.title, "Blocked");
    assert.equal(rig.selects[0]!.options.length, 4);
  },
);
