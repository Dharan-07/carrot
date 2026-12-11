
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getGitDiff } from "../../src/git/diff-provider.js";

describe("getGitDiff", () => {
  let repositoryPath: string;
  let nonGitPath: string;

  beforeAll(() => {
    repositoryPath = mkdtempSync(join(tmpdir(), "carrot-git-"));
    nonGitPath = mkdtempSync(join(tmpdir(), "carrot-non-git-"));

    execFileSync("git", ["init"], { cwd: repositoryPath });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repositoryPath
    });
    execFileSync("git", ["config", "user.name", "Carrot Test"], {
      cwd: repositoryPath
    });

    writeFileSync(join(repositoryPath, "example.ts"), 'const message = "hello";\n');

    execFileSync("git", ["add", "."], { cwd: repositoryPath });
    execFileSync("git", ["commit", "-m", "Initial commit"], {
      cwd: repositoryPath
    });
  });

  afterAll(() => {
    rmSync(repositoryPath, { recursive: true, force: true });
    rmSync(nonGitPath, { recursive: true, force: true });
  });

  it("returns changed code from a Git repository", async () => {
    writeFileSync(
      join(repositoryPath, "example.ts"),
      'const message = "hello carrot";\n'
    );

    const diff = await getGitDiff(repositoryPath);

    expect(diff).toContain("hello carrot");
    expect(diff).toContain("hello");
  });

  it("returns an empty string when there are no changes", async () => {
    execFileSync("git", ["checkout", "--", "example.ts"], {
      cwd: repositoryPath
    });

    const diff = await getGitDiff(repositoryPath);

    expect(diff).toBe("");
  });

  it("throws an error for a non-Git directory", async () => {
    await expect(getGitDiff(nonGitPath)).rejects.toThrow(
      "Failed to retrieve Git diff"
    );
  });
});
