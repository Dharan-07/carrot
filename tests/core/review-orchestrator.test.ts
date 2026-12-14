import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { orchestrateReview } from "../../src/core/review-orchestrator.js";

describe("orchestrateReview", () => {
  it("collects Git changes and reports hasChanges=true when changes exist", async () => {
    const progress: string[] = [];
    const collectChanges = vi.fn().mockResolvedValue({
      stagedDiff: "diff --git a/a.ts b/a.ts",
      unstagedDiff: "",
      untrackedFiles: []
    });

    const result = await orchestrateReview(
      {
        mode: "diff",
        repositoryPath: "/repo",
        onProgress: (msg) => progress.push(msg)
      },
      { collectChanges }
    );

    expect(collectChanges).toHaveBeenCalledWith("/repo");
    expect(progress).toEqual([
      "Collecting Git changes (staged, unstaged, untracked)..."
    ]);
    expect(result).toEqual({
      mode: "diff",
      repositoryPath: "/repo",
      changes: {
        stagedDiff: "diff --git a/a.ts b/a.ts",
        unstagedDiff: "",
        untrackedFiles: []
      },
      hasChanges: true
    });
  });

  it("reports hasChanges=false when diff mode finds no changes", async () => {
    const collectChanges = vi.fn().mockResolvedValue({
      stagedDiff: "",
      unstagedDiff: "",
      untrackedFiles: []
    });

    const result = await orchestrateReview(
      { mode: "diff", repositoryPath: "/repo" },
      { collectChanges }
    );

    expect(result.mode).toBe("diff");
    if (result.mode === "diff") {
      expect(result.hasChanges).toBe(false);
    }
  });

  it("scans repository files in all mode", async () => {
    const progress: string[] = [];
    const scanRepo = vi.fn().mockResolvedValue({
      rootPath: "/repo-root",
      files: [{ path: "src/index.ts", content: "export const a = 1;\n" }]
    });

    const result = await orchestrateReview(
      {
        mode: "all",
        repositoryPath: "/repo-root/src",
        onProgress: (msg) => progress.push(msg)
      },
      { scanRepo }
    );

    expect(scanRepo).toHaveBeenCalledWith("/repo-root/src");
    expect(progress).toEqual(["Scanning repository source files..."]);
    expect(result).toEqual({
      mode: "all",
      repositoryPath: "/repo-root",
      scan: {
        rootPath: "/repo-root",
        files: [{ path: "src/index.ts", content: "export const a = 1;\n" }]
      },
      fileCount: 1
    });
  });

  describe("integration with real Git repository", () => {
    let repoDir: string;

    beforeEach(() => {
      repoDir = mkdtempSync(join(tmpdir(), "carrot-orch-"));
      execFileSync("git", ["init"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir
      });
      execFileSync("git", ["config", "user.name", "Carrot Test"], {
        cwd: repoDir
      });
      writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    });

    afterEach(() => {
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    it("orchestrates both diff and all modes against a real repo", async () => {
      writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");

      const diffResult = await orchestrateReview({
        mode: "diff",
        repositoryPath: repoDir
      });
      expect(diffResult.mode).toBe("diff");
      if (diffResult.mode === "diff") {
        expect(diffResult.hasChanges).toBe(true);
        expect(diffResult.changes.unstagedDiff).toContain("export const v = 2;");
      }

      const allResult = await orchestrateReview({
        mode: "all",
        repositoryPath: repoDir
      });
      expect(allResult.mode).toBe("all");
      if (allResult.mode === "all") {
        expect(allResult.repositoryPath).toBe(realpathSync.native(repoDir));
        expect(allResult.fileCount).toBe(1);
        expect(allResult.scan.files[0].path).toBe("app.ts");
      }
    });
  });

  it("resolves provider and attaches AI review report when runAiReview=true", async () => {
    const collectChanges = vi.fn().mockResolvedValue({
      stagedDiff: "diff --git a/a.ts b/a.ts\n+++ b/a.ts\n+const a = 1;",
      unstagedDiff: "",
      untrackedFiles: []
    });
    const fakeProvider = {
      name: "ollama",
      checkAvailability: vi.fn(),
      selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
      complete: vi.fn()
    };
    const resolveProvider = vi.fn().mockResolvedValue(fakeProvider);
    const runReview = vi.fn().mockResolvedValue({
      provider: "ollama",
      model: "qwen2.5-coder:3b",
      mode: "diff",
      repositoryPath: "/repo",
      reviewedFiles: ["a.ts"],
      findings: [],
      warnings: [],
      batchesProcessed: 1,
      durationMs: 100
    });

    const result = await orchestrateReview(
      {
        mode: "diff",
        repositoryPath: "/repo",
        runAiReview: true,
        provider: "auto",
        model: "qwen2.5-coder:3b"
      },
      { collectChanges, resolveProvider, runReview }
    );

    expect(resolveProvider).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "auto", model: "qwen2.5-coder:3b" })
    );
    expect(runReview).toHaveBeenCalledTimes(1);
    expect(result.report?.model).toBe("qwen2.5-coder:3b");
  });

  it("builds AST & dependency context when includeContext=true", async () => {
    const collectChanges = vi.fn().mockResolvedValue({
      stagedDiff: "diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n+const a = 1;",
      unstagedDiff: "",
      untrackedFiles: []
    });
    const scanRepo = vi.fn().mockResolvedValue({
      rootPath: "/repo",
      files: [{ path: "src/a.ts", content: "export const a = 1;" }]
    });
    const buildContext = vi.fn().mockResolvedValue({
      targetAnalyses: [],
      graph: {
        analyses: new Map(),
        importsByFile: new Map(),
        importedByFile: new Map(),
        externalDepsByFile: new Map()
      },
      relatedFiles: [],
      retrievedChunks: [],
      contextPrompt: "### Target File AST Structure\n- src/a.ts",
      usedEmbeddings: false
    });
    const fakeProvider = {
      name: "ollama",
      checkAvailability: vi.fn(),
      selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
      complete: vi.fn()
    };
    const resolveProvider = vi.fn().mockResolvedValue(fakeProvider);
    const runReview = vi.fn().mockResolvedValue({
      provider: "ollama",
      model: "qwen2.5-coder:3b",
      mode: "diff",
      repositoryPath: "/repo",
      reviewedFiles: ["src/a.ts"],
      findings: [],
      warnings: [],
      batchesProcessed: 1,
      durationMs: 50
    });

    await orchestrateReview(
      {
        mode: "diff",
        repositoryPath: "/repo",
        runAiReview: true,
        includeContext: true
      },
      { collectChanges, scanRepo, buildContext, resolveProvider, runReview }
    );

    expect(scanRepo).toHaveBeenCalledWith("/repo");
    expect(buildContext).toHaveBeenCalledWith(
      expect.objectContaining({
        targetFiles: ["src/a.ts"],
        useEmbeddings: false
      })
    );
    expect(runReview).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        contextPrompt: "### Target File AST Structure\n- src/a.ts"
      })
    );
  });
});
