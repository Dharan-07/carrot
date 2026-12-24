import { describe, it, expect } from "vitest";
import { detectAstLanguage } from "../../src/intelligence/ast-analyzer.js";

describe("detectAstLanguage", () => {
  it("returns 'typescript' for .ts files", () => {
    expect(detectAstLanguage("path/to/file.ts")).toBe("typescript");
  });

  it("returns 'javascript' for .js files", () => {
    expect(detectAstLanguage("path/to/file.js")).toBe("javascript");
  });

  it("returns 'unsupported' for unknown extensions", () => {
    expect(detectAstLanguage("path/to/file.txt")).toBe("unsupported");
  });
});
