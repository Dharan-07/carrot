import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectGitChanges } from "../../src/git/change-collector.js";

function initGitRepo(repoPath: string): void {
  execFileSync("git", ["init"], { cwd: repoPath });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoPath
  });
  execFileSync("git", ["config", "user.name", "Carrot Test"], {
    cwd: repoPath
  });

  writeFileSync(join(repoPath, "staged.ts"), 'export const a = "initial";\n');
  writeFileSync(join(repoPath, "unstaged.ts"), 'export const b = "initial";\n');

  execFileSync("git", ["add", "."], { cwd: repoPath });
  execFileSync("git", ["commit", "-m", "Initial commit"], {
    cwd: repoPath
  });
}

describe("collectGitChanges", () => {
  let repositoryPath: string;
  let nonGitPath: string;

  beforeEach(() => {
    repositoryPath = mkdtempSync(join(tmpdir(), "carrot-collector-"));
    nonGitPath = mkdtempSync(join(tmpdir(), "carrot-non-git-"));
    initGitRepo(repositoryPath);
  });

  afterEach(() => {
    rmSync(repositoryPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(nonGitPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("returns empty diffs and no untracked files in a clean repository", async () => {
    const result = await collectGitChanges(repositoryPath);

    expect(result.stagedDiff).toBe("");
    expect(result.unstagedDiff).toBe("");
    expect(result.untrackedFiles).toEqual([]);
  });

  it("collects staged, unstaged, and untracked changes together", async () => {
    writeFileSync(join(repositoryPath, "staged.ts"), 'export const a = "staged";\n');
    execFileSync("git", ["add", "staged.ts"], { cwd: repositoryPath });

    writeFileSync(join(repositoryPath, "unstaged.ts"), 'export const b = "unstaged";\n');
    writeFileSync(join(repositoryPath, "new-file.ts"), 'export const c = "untracked";\n');

    const result = await collectGitChanges(repositoryPath);

    expect(result.stagedDiff).toContain("staged.ts");
    expect(result.stagedDiff).toContain('"staged"');
    expect(result.unstagedDiff).toContain("unstaged.ts");
    expect(result.unstagedDiff).toContain('"unstaged"');
    expect(result.untrackedFiles).toEqual([
      {
        path: "new-file.ts",
        content: 'export const c = "untracked";\n'
      }
    ]);
  });

  it("filters out unsupported and binary untracked files while keeping valid ones", async () => {
    writeFileSync(join(repositoryPath, "valid.ts"), "export const ok = true;\n");
    writeFileSync(join(repositoryPath, "logo.png"), "fake image bytes");
    writeFileSync(join(repositoryPath, "binary.ts"), Buffer.from([0, 1, 2, 3]));

    const result = await collectGitChanges(repositoryPath);

    expect(result.untrackedFiles).toEqual([
      {
        path: "valid.ts",
        content: "export const ok = true;\n"
      }
    ]);
  });

  it("throws an error for a non-Git directory", async () => {
    await expect(collectGitChanges(nonGitPath)).rejects.toThrow(
      "Failed to retrieve Git changes"
    );
  });
});
