import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "index.css"), "utf8");

describe("index.css mobile bottom nav while typing", () => {
  it("hides the bottom nav while the on-screen keyboard is open", () => {
    expect(css).toMatch(
      /\.paperclip-app-shell\[data-keyboard-open="true"\] \.mobile-bottom-nav\s*\{\s*display:\s*none;\s*\}/,
    );
  });
});
