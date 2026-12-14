import { describe, it, expect, vi } from "vitest";
import type { LLMProvider } from "../../src/ai/llm-provider.js";
import {
  buildDiffReviewBatches,
  buildFileReviewBatches,
  extractFilesFromDiff
} from "../../src/ai/prompts/review-prompt.js";
import { runCodeReview } from "../../src/ai/review-engine.js";

function createMockProvider(
  responses: string[],
  model = "qwen2.5-coder:3b"
): LLMProvider {
  let callIndex = 0;
  return {
    name: "ollama",
    checkAvailability: vi.fn().mockResolvedValue({
      available: true,
      provider: "ollama",
      models: [model]
    }),
    selectModel: vi.fn().mockResolvedValue(model),
    complete: vi.fn().mockImplementation(async () => {
      const content = responses[Math.min(callIndex, responses.length - 1)];
      callIndex++;
      return {
        provider: "ollama",
        model,
        content,
        done: true
      };
    })
  };
}

describe("review-prompt helpers", () => {
  it("extracts changed file paths from unified git diffs", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-const a = 1;",
      "+const a = 2;"
    ].join("\n");

    expect(extractFilesFromDiff(diff)).toEqual(["src/a.ts"]);
  });

  it("splits multiple files into context-safe batches", () => {
    const files = [
      { path: "a.ts", content: "a".repeat(1600) },
      { path: "b.ts", content: "b".repeat(1600) },
      { path: "c.ts", content: "c".repeat(1600) }
    ];

    const batches = buildFileReviewBatches(files, 1600, 1024);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flatMap((b) => b.validFiles)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("builds diff batches including staged, unstaged, and untracked files", () => {
    const batches = buildDiffReviewBatches({
      stagedDiff: "diff --git a/staged.ts b/staged.ts\n+++ b/staged.ts\n+const x = 1;",
      unstagedDiff: "",
      untrackedFiles: [{ path: "new.ts", content: "export const y = 2;" }]
    });

    expect(batches).toHaveLength(1);
    expect(batches[0].validFiles).toEqual(["staged.ts", "new.ts"]);
    expect(batches[0].userPrompt).toContain("=== STAGED GIT DIFF ===");
    expect(batches[0].userPrompt).toContain("=== FILE: new.ts ===");
  });
});

describe("runCodeReview", () => {
  it("returns an empty report without calling complete when there are no changes", async () => {
    const provider = createMockProvider([]);

    const report = await runCodeReview(
      {
        mode: "diff",
        repositoryPath: "/repo",
        changes: { stagedDiff: "", unstagedDiff: "", untrackedFiles: [] }
      },
      { provider }
    );

    expect(provider.complete).not.toHaveBeenCalled();
    expect(report.batchesProcessed).toBe(0);
    expect(report.findings).toEqual([]);
  });

  it("reviews diff changes and returns validated findings", async () => {
    const provider = createMockProvider([
      JSON.stringify({
        findings: [
          {
            severity: "high",
            category: "security",
            file: "src/db.ts",
            line: 2,
            title: "SQL injection",
            evidence: 'db.query("SELECT * FROM u WHERE id=" + id)',
            description: "User input is concatenated directly into SQL.",
            suggestion: "Use parameterized query placeholders."
          }
        ]
      })
    ]);

    const report = await runCodeReview(
      {
        mode: "diff",
        repositoryPath: "/repo",
        changes: {
          stagedDiff: "",
          unstagedDiff:
            'diff --git a/src/db.ts b/src/db.ts\n+++ b/src/db.ts\n+db.query("SELECT * FROM u WHERE id=" + id)',
          untrackedFiles: []
        }
      },
      { provider }
    );

    expect(report.provider).toBe("ollama");
    expect(report.model).toBe("qwen2.5-coder:3b");
    expect(report.reviewedFiles).toEqual(["src/db.ts"]);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].title).toBe("SQL injection");
  });

  it("retries once when the model returns invalid JSON and succeeds on repair", async () => {
    const provider = createMockProvider([
      "Oops, here is my review in plain text without JSON.",
      JSON.stringify({
        findings: [
          {
            severity: "medium",
            category: "bug",
            file: "src/index.ts",
            line: 1,
            title: "Possible null access",
            evidence: "user.name",
            description: "user can be null before accessing name.",
            suggestion: "Guard with if (!user) return."
          }
        ]
      })
    ]);

    const report = await runCodeReview(
      {
        mode: "all",
        repositoryPath: "/repo",
        scan: {
          rootPath: "/repo",
          files: [{ path: "src/index.ts", content: "console.log(user.name);" }]
        }
      },
      { provider, maxRetries: 1 }
    );

    expect(provider.complete).toHaveBeenCalledTimes(2);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].file).toBe("src/index.ts");
  });

  it("retries when all returned findings are malformed and succeeds on repair", async () => {
    const provider = createMockProvider([
      JSON.stringify({
        findings: [{ title: "Incomplete finding" }]
      }),
      JSON.stringify({
        findings: [
          {
            severity: "high",
            category: "security",
            file: "src/index.ts",
            line: 2,
            title: "Hardcoded secret",
            evidence: 'const secret = "abc";',
            description: "Secret is hardcoded in source code.",
            suggestion: "Load secret from environment variables."
          }
        ]
      })
    ]);

    const report = await runCodeReview(
      {
        mode: "all",
        repositoryPath: "/repo",
        scan: {
          rootPath: "/repo",
          files: [{ path: "src/index.ts", content: 'const secret = "abc";' }]
        }
      },
      { provider, maxRetries: 1 }
    );

    expect(provider.complete).toHaveBeenCalledTimes(2);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].title).toBe("Hardcoded secret");
  });

  it("caps each review batch at ~2500 input tokens even with large maxContextTokens", async () => {
    const provider = createMockProvider([JSON.stringify({ findings: [] })]);
    const files = [
      { path: "a.ts", content: "x".repeat(7000) },
      { path: "b.ts", content: "y".repeat(7000) }
    ];

    const report = await runCodeReview(
      {
        mode: "all",
        repositoryPath: "/repo",
        scan: { rootPath: "/repo", files }
      },
      { provider, maxContextTokens: 8192 }
    );

    expect(report.batchesProcessed).toBe(2);
    expect(provider.complete).toHaveBeenCalledTimes(2);
  });

  it("skips a malformed batch with a warning instead of aborting multi-batch reviews", async () => {
    const provider = createMockProvider([
      JSON.stringify({
        findings: [
          {
            severity: "high",
            category: "bug",
            file: "a.ts",
            line: 1,
            title: "First batch bug",
            evidence: "x",
            description: "First batch description text.",
            suggestion: "Fix the first batch bug."
          }
        ]
      }),
      JSON.stringify({ unexpected: "format" }),
      JSON.stringify({ unexpected: "still-bad" })
    ]);
    const files = [
      { path: "a.ts", content: "x".repeat(7000) },
      { path: "b.ts", content: "y".repeat(7000) }
    ];

    const report = await runCodeReview(
      {
        mode: "all",
        repositoryPath: "/repo",
        scan: { rootPath: "/repo", files }
      },
      { provider, maxContextTokens: 8192, maxRetries: 1 }
    );

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].file).toBe("a.ts");
    expect(report.warnings.some((w) => w.includes("Batch 2/2 (b.ts) skipped"))).toBe(true);
  });
});
