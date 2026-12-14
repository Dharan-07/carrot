import { describe, it, expect, vi } from "vitest";
import type { LLMProvider } from "../../src/ai/llm-provider.js";
import {
  analyzeRepositoryCoverageGaps,
  computeImportSpecifier,
  extractGeneratedTestCode,
  findCoverageGaps,
  generateTestsForFile,
  isTestFilePath,
  regenerateImprovedTest,
  resolveDefaultTestPath,
  validateTestCodeSyntax
} from "../../src/testing/test-generator.js";

function createMockProvider(responses: string[]): LLMProvider {
  let idx = 0;
  return {
    name: "ollama",
    checkAvailability: vi.fn(),
    selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
    complete: vi.fn().mockImplementation(async () => {
      const content = responses[Math.min(idx, responses.length - 1)];
      idx++;
      return {
        provider: "ollama",
        model: "qwen2.5-coder:3b",
        content,
        done: true
      };
    })
  };
}

describe("test-generator", () => {
  it("computes default test paths, test file detection, and ESM .js import specifiers", () => {
    expect(resolveDefaultTestPath("src/ai/ollama-client.ts")).toBe(
      "tests/ai/ollama-client.test.ts"
    );
    expect(resolveDefaultTestPath("src/app.tsx")).toBe("tests/app.test.ts");
    expect(
      computeImportSpecifier("tests/ai/ollama-client.test.ts", "src/ai/ollama-client.ts")
    ).toBe("../../src/ai/ollama-client.js");

    expect(isTestFilePath("src/foo.test.ts")).toBe(true);
    expect(isTestFilePath("src/foo.spec.js")).toBe(true);
    expect(isTestFilePath("src/foo.test.mts")).toBe(true);
    expect(isTestFilePath("src/foo.spec.cjs")).toBe(true);
    expect(isTestFilePath("src/foo.ts")).toBe(false);
    expect(isTestFilePath("tests/bar.js")).toBe(false);
  });

  it("analyzes existing tests to identify untested exported symbols", () => {
    const targetFile = {
      path: "src/math.ts",
      content: [
        "export function add(a: number, b: number) { return a + b; }",
        "export function divide(a: number, b: number) { return a / b; }",
        "export class Calculator { multiply(a: number, b: number) { return a * b; } }"
      ].join("\n")
    };

    const existingTests = [
      {
        path: "tests/math.test.ts",
        content:
          'import { add } from "../src/math.js";\nit("adds", () => expect(add(1, 2)).toBe(3));'
      }
    ];

    const gaps = findCoverageGaps(targetFile, existingTests);
    expect(gaps.testedSymbols).toEqual(["add"]);
    expect(gaps.untestedSymbols.map((s) => s.name)).toEqual([
      "divide",
      "Calculator",
      "multiply"
    ]);
  });

  it("validates TypeScript test syntax without executing code", () => {
    expect(
      validateTestCodeSyntax(
        'import { it, expect } from "vitest";\nit("works", () => { expect(1).toBe(1); });'
      ).valid
    ).toBe(true);

    expect(validateTestCodeSyntax("export const x = 1;").valid).toBe(false);

    const badSyntax = validateTestCodeSyntax(
      'import { it, expect } from "vitest";\nit("broken", () => { expect(1).toBe(1; });'
    );
    expect(badSyntax.valid).toBe(false);
    expect(badSyntax.error).toContain("syntax error");
  });

  it("generates tests and repairs syntax errors automatically", async () => {
    const provider = createMockProvider([
      '```ts\nimport { it, expect } from "vitest";\nit("bad", () => { expect(1).toBe(1; });\n```',
      '```ts\nimport { it, expect } from "vitest";\nimport { add } from "../src/math.js";\nit("adds", () => { expect(add(2, 3)).toBe(5); });\n```'
    ]);

    const result = await generateTestsForFile({
      targetFile: {
        path: "src/math.ts",
        content: "export function add(a: number, b: number) { return a + b; }"
      },
      provider
    });

    expect(provider.complete).toHaveBeenCalledTimes(2);
    expect(result.outputTestPath).toBe("tests/math.test.ts");
    expect(result.testCode).toContain("expect(add(2, 3)).toBe(5)");
  });

  it("retries when Ollama aborts with token repeat limit reached", async () => {
    const provider: LLMProvider = {
      name: "ollama",
      checkAvailability: vi.fn(),
      selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
      complete: vi
        .fn()
        .mockRejectedValueOnce(
          new Error('Ollama API returned HTTP 500: {"error":"prediction aborted, token repeat limit reached"}')
        )
        .mockResolvedValueOnce({
          provider: "ollama",
          model: "qwen2.5-coder:3b",
          content:
            '```ts\nimport { it, expect } from "vitest";\nimport { add } from "../src/math.js";\nit("adds", () => expect(add(1, 2)).toBe(3));\n```',
          done: true
        })
    };

    const result = await generateTestsForFile({
      targetFile: {
        path: "src/math.ts",
        content: "export function add(a: number, b: number) { return a + b; }"
      },
      provider
    });

    expect(provider.complete).toHaveBeenCalledTimes(2);
    expect(result.testCode).toContain("expect(add(1, 2)).toBe(3)");
  });

  it("analyzes repository-wide gaps skipping test/non-code files and ranking most untested first", () => {
    const files = [
      { path: "README.md", content: "# Docs" },
      { path: "tests/a.test.ts", content: "it('x', () => expect(1).toBe(1));" },
      { path: "src/a.ts", content: "export function f1() { return 1; }" },
      {
        path: "src/b.ts",
        content:
          "export function b1() { return 1; }\nexport function b2() { return 2; }"
      }
    ];

    const report = analyzeRepositoryCoverageGaps(files, [files[1]]);
    expect(report.map((r) => r.targetFile)).toEqual(["src/b.ts", "src/a.ts"]);
    expect(report[0].untestedSymbols).toHaveLength(2);
    expect(report[1].untestedSymbols).toHaveLength(1);
  });

  it("extracts outermost code fence without truncating nested backticks inside string literals", () => {
    const wrapped = [
      "```ts",
      'import { describe, it, expect } from "vitest";',
      'describe("extract", () => {',
      '  it("handles fenced string", () => {',
      '    const raw = "```ts\\nconst x = 1;\\n```";',
      '    expect(raw).toContain("```ts");',
      "  });",
      "});",
      "```"
    ].join("\n");

    const extracted = extractGeneratedTestCode(wrapped);
    expect(extracted.testCode).toContain('const raw = "```ts\\nconst x = 1;\\n```";');
    expect(validateTestCodeSyntax(extracted.testCode)).toEqual({ valid: true });
  });

  it("regenerates an improved test after Docker failure diagnosis", async () => {
    const provider = createMockProvider([
      '```ts\nimport { describe, it, expect } from "vitest";\nimport { foo } from "../src/foo.js";\ndescribe("foo", () => {\n  it("works", () => {\n    expect(foo()).toBe(true);\n  });\n});\n```'
    ]);

    const result = await regenerateImprovedTest({
      targetFile: {
        path: "src/foo.ts",
        content: "export function foo() { return true; }"
      },
      failingTestCode: "failing code",
      diagnosis: "some diagnosis",
      provider
    });

    expect(result.model).toBe("qwen2.5-coder:3b");
    expect(result.testCode).toContain("describe");
    expect(provider.complete).toHaveBeenCalled();
  });
});
