import { describe, expect, it, vi } from "vitest";
import type { LLMProvider } from "../../src/ai/llm-provider.js";
import { runCodeReview } from "../../src/ai/review-engine.js";

interface BenchmarkCase {
  name: string;
  file: string;
  content: string;
  expectedCategory: "security" | "bug" | "error-handling";
  mockFinding: {
    severity: "high" | "medium";
    category: "security" | "bug" | "error-handling";
    file: string;
    line: number;
    evidence: string;
    title: string;
    description: string;
    suggestion: string;
  };
}

const BENCHMARK_DATASET: BenchmarkCase[] = [
  {
    name: "command injection via template interpolation",
    file: "src/exec.ts",
    content: [
      'import { exec } from "node:child_process";',
      "export function runUserCommand(input: string) {",
      "  return exec(`ls ${input}`);",
      "}"
    ].join("\n"),
    expectedCategory: "security",
    mockFinding: {
      severity: "high",
      category: "security",
      file: "src/exec.ts",
      line: 3,
      evidence: "return exec(`ls ${input}`);",
      title: "Command injection vulnerability",
      description: "Unsanitized user input is interpolated into a shell command.",
      suggestion: "Use execFile with an explicit argument array instead of exec."
    }
  },
  {
    name: "falsy zero check bug",
    file: "src/block.ts",
    content: [
      "export function isValidBlock(block: { number?: number }) {",
      "  if (!block.number) return false;",
      "  return true;",
      "}"
    ].join("\n"),
    expectedCategory: "bug",
    mockFinding: {
      severity: "medium",
      category: "bug",
      file: "src/block.ts",
      line: 2,
      evidence: "if (!block.number) return false;",
      title: "Genesis block number 0 rejected as falsy",
      description: "!block.number treats 0 as missing.",
      suggestion: "Check block.number === undefined || block.number === null."
    }
  },
  {
    name: "unhandled async json parse error",
    file: "src/parse.ts",
    content: [
      "export function parsePayload(raw: string) {",
      "  return JSON.parse(raw);",
      "}"
    ].join("\n"),
    expectedCategory: "error-handling",
    mockFinding: {
      severity: "medium",
      category: "error-handling",
      file: "src/parse.ts",
      line: 2,
      evidence: "return JSON.parse(raw);",
      title: "Unguarded JSON.parse on untrusted input",
      description: "Malformed JSON throws an unhandled SyntaxError.",
      suggestion: "Wrap JSON.parse in try/catch and handle invalid payloads explicitly."
    }
  }
];

describe("Phase 8 offline review quality benchmark", () => {
  it("keeps grounded defects while filtering out hallucinated/duplicate findings", async () => {
    const start = Date.now();

    for (const sample of BENCHMARK_DATASET) {
      const provider: LLMProvider = {
        name: "ollama",
        checkAvailability: vi.fn().mockResolvedValue({
          available: true,
          provider: "ollama",
          models: ["qwen2.5-coder:7b"]
        }),
        selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:7b"),
        complete: vi.fn().mockResolvedValue({
          provider: "ollama",
          model: "qwen2.5-coder:7b",
          content: JSON.stringify({
            findings: [
              sample.mockFinding,
              // Duplicate finding should be deduplicated
              { ...sample.mockFinding },
              // Hallucinated file should be filtered out
              {
                ...sample.mockFinding,
                file: "src/non-existent-hallucinated.ts",
                title: "Hallucinated issue"
              }
            ]
          }),
          done: true
        })
      };

      const result = await runCodeReview(
        {
          mode: "all",
          repositoryPath: "/bench-repo",
          scan: {
            rootPath: "/bench-repo",
            files: [{ path: sample.file, content: sample.content }]
          }
        },
        { provider }
      );

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0].category).toBe(sample.expectedCategory);
      expect(result.findings[0].file).toBe(sample.file);
    }

    expect(Date.now() - start).toBeLessThan(5_000);
  });
});
