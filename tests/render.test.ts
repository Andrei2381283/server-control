import { describe, expect, it } from "vitest";
import { splitDiff, splitPlainText } from "../src/render.js";

describe("Telegram rendering", () => {
  it("keeps text chunks within the limit", () => {
    const chunks = splitPlainText("one\ntwo\nthree\nfour", 8);
    expect(chunks).toEqual(["one\ntwo\n", "three\n", "four"]);
    expect(chunks.every((chunk) => chunk.length <= 8)).toBe(true);
  });

  it("wraps each diff chunk in a diff code block", () => {
    const chunks = splitDiff("+one\n-two\n unchanged", 20);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.startsWith("```diff\n") && chunk.endsWith("\n```"))).toBe(true);
  });
});
