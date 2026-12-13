import { describe, it, expect } from "vitest";
import { chunkSourceFile } from "../../src/intelligence/chunker.js";

describe("chunkSourceFile", () => {
  it("chunks along AST symbol boundaries while preserving module headers", () => {
    const content = [
      'import { a } from "./a.js";',
      "",
      "export function first() {",
      "  return 1;",
      "}",
      "",
      "export function second() {",
      "  return 2;",
      "}"
    ].join("\n");

    const chunks = chunkSourceFile({ path: "src/sample.ts", content });

    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toMatchObject({
      kind: "module",
      startLine: 1,
      endLine: 2
    });
    expect(chunks[1]).toMatchObject({
      kind: "function",
      symbolName: "first",
      startLine: 3,
      endLine: 5
    });
    expect(chunks[2]).toMatchObject({
      kind: "function",
      symbolName: "second",
      startLine: 7,
      endLine: 9
    });
  });

  it("splits oversized functions into overlapping line windows", () => {
    const bodyLines = Array.from({ length: 40 }, (_, i) => `  const v${i} = ${i};`);
    const content = [
      "export function bigFunction() {",
      ...bodyLines,
      "}"
    ].join("\n");

    const chunks = chunkSourceFile(
      { path: "src/big.ts", content },
      { maxChunkTokens: 80, overlapLines: 3 }
    );

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((c) => c.symbolName === "bigFunction")).toBe(true);
    expect(chunks[0].startLine).toBe(1);
    expect(chunks[chunks.length - 1].endLine).toBe(42);
    // Overlap means chunk[1] starts at or before chunk[0].endLine
    expect(chunks[1].startLine).toBeLessThanOrEqual(chunks[0].endLine);
  });
});
