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
        expect(allResult.repositoryPath).toBe(realpathSync(repoDir));
        expect(allResult.fileCount).toBe(1);
        expect(allResult.scan.files[0].path).toBe("app.ts");
      }
    });
  });
});
