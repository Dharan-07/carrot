import { describe, it, expect } from "vitest";
import type { CodeReviewReport } from "../../src/ai/review-engine.js";
import { formatJsonReport } from "../../src/output/json-reporter.js";
import { formatTerminalReport } from "../../src/output/terminal-reporter.js";

const sampleReport: CodeReviewReport = {
  provider: "ollama",
  model: "qwen2.5-coder:3b",
  mode: "diff",
  repositoryPath: "/repo",
  reviewedFiles: ["src/auth.ts"],
  findings: [
    {
      severity: "high",
      category: "security",
      file: "src/auth.ts",
      line: 42,
      title: "Missing authorization check",
      evidence: "await deleteAccount(req.params.id);",
      description: "Sensitive operation lacks an authorization check.",
      suggestion: "Validate the user's permissions before execution."
    }
  ],
  warnings: ["Dropped finding for unreviewed or hallucinated file: ghost.ts"],
  batchesProcessed: 1,
  durationMs: 1250
};

describe("reporters", () => {
  it("formats a readable terminal report with findings and warnings", () => {
    const output = formatTerminalReport(sampleReport);

    expect(output).toContain("Carrot Code Review (DIFF)");
    expect(output).toContain("ollama (qwen2.5-coder:3b)");
    expect(output).toContain("Breakdown  : high=1");
    expect(output).toContain("[HIGH] (security) src/auth.ts:42 - Missing authorization check");
    expect(output).toContain("Evidence   : await deleteAccount(req.params.id);");
    expect(output).toContain("Warnings (1):");
  });

  it("prints No issues found when report has zero findings", () => {
    const output = formatTerminalReport({
      ...sampleReport,
      findings: [],
      warnings: []
    });

    expect(output).toContain("No issues found.");
  });

  it("formats a structured JSON report with severity summary", () => {
    const json = formatJsonReport(sampleReport);
    const parsed = JSON.parse(json);

    expect(parsed.provider).toBe("ollama");
    expect(parsed.summary).toEqual({
      totalFindings: 1,
      bySeverity: {
        critical: 0,
        high: 1,
        medium: 0,
        low: 0,
        info: 0
      }
    });
    expect(parsed.findings).toHaveLength(1);
  });
});
