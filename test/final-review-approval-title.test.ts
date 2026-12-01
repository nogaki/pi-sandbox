/**
 * Final-review regression: an approval target that fits the 500-character TUI
 * page limit but is wider than the terminal must be readable to its end.
 */
import test from "node:test";

import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { showPermissionPrompt } from "../src/ui.ts";

const HEAD = "HEAD-";
const TAIL = "-TAIL-END";
// Under the 500-character page size, but far wider than the 40-column render.
const TITLE = `${HEAD}${"x".repeat(140)}${TAIL}`;

type Component = {
  render(width: number): string[];
  handleInput(data: string): void;
  dispose?(): void;
};

function fakeApi() {
  return { events: { emit: () => undefined } } as unknown as ExtensionAPI;
}

/** A TUI host: the prompt renders a custom component, never a select dialog. */
function tuiRig() {
  let component: Component | undefined;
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
        throw new Error("the TUI prompt must not use a select dialog");
      },
    },
  } as unknown as ExtensionContext;
  return { ctx, component: () => component };
}

test(
  "a title ending in a wide grapheme wraps instead of losing the last character",
  { timeout: 10_000 },
  async (t) => {
    const rig = tuiRig();
    // 39 single-column characters plus a two-column grapheme: the last
    // character does not fit the 40-column line and must wrap, not vanish.
    const title = `${"x".repeat(39)}❤️`;
    const prompt = showPermissionPrompt(fakeApi(), rig.ctx, title, "example.test", () => null, 30);
    await setImmediate();
    const component = rig.component();
    assert.ok(component, "the TUI prompt custom component must be rendered");
    t.after(() => component.dispose?.());

    const width = 40;
    const lines = component.render(width);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, `a rendered line must fit the width: ${line}`);
    }
    const shown = lines.join("\n");
    // The title is rendered before the blank line that separates it from the
    // options, so only count characters in the title region.
    const titleShown = lines.slice(0, lines.indexOf("")).join("");
    assert.equal(
      titleShown.split("x").length - 1,
      39,
      `all 39 single-column characters must remain visible, got:\n${shown}`,
    );
    assert.ok(
      titleShown.includes("❤"),
      `the wide final grapheme must wrap onto another line instead of being truncated, got:\n${shown}`,
    );

    component.handleInput("s");
    assert.deepEqual(await prompt, { action: "session", value: "example.test" });
  },
);

test(
  "an approval title under the page limit but wider than the terminal is shown to the end",
  { timeout: 10_000 },
  async (t) => {
    const rig = tuiRig();
    const prompt = showPermissionPrompt(fakeApi(), rig.ctx, TITLE, "example.test", () => null, 30);
    await setImmediate();
    const component = rig.component();
    assert.ok(component, "the TUI prompt custom component must be rendered");
    // On an assertion failure the prompt is still open; dispose clears its timer.
    t.after(() => component.dispose?.());

    const width = 40;
    const render = (): string => {
      const lines = component.render(width);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `a rendered line must fit the width: ${line}`);
      }
      return lines.join("\n");
    };

    let shown = render();
    assert.ok(shown.includes(HEAD), "the start of the approval target must remain visible");

    // The end may be wrapped onto another line or reached by paging; either way
    // the whole target must be readable, not silently truncated.
    for (let attempt = 0; attempt < 20 && !shown.includes(TAIL); attempt++) {
      component.handleInput(attempt % 2 === 0 ? "\x1b[C" : "\x1b[6~");
      shown = render();
    }
    assert.ok(
      shown.includes(TAIL),
      `the tail of a title that fits the 500-character page limit must be reachable, got:\n${shown}`,
    );

    component.handleInput("s");
    assert.deepEqual(await prompt, { action: "session", value: "example.test" });
  },
);
