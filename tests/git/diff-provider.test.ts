
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getGitChanges } from "../../src/git/diff-provider.js";

describe("getGitChanges ", () => {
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

        const diff = await getGitChanges(repositoryPath);

        expect(diff.unstagedDiff).toContain("hello carrot");
        expect(diff.unstagedDiff).toContain("hello");
    });

    it("returns an empty string when there are no changes", async () => {
        execFileSync("git", ["checkout", "--", "example.ts"], {
            cwd: repositoryPath
        });

        const diff = await getGitChanges(repositoryPath);

        expect(diff.unstagedDiff).toBe("");
        expect(diff.stagedDiff).toBe("");
        expect(diff.untrackedFiles).toEqual([]);
    });

    it("throws an error for a non-Git directory", async () => {
        await expect(getGitChanges(nonGitPath)).rejects.toThrow(
            "Failed to retrieve Git changes"
        );
    });


    it("detects staged changes", async () => {
        writeFileSync(
            join(repositoryPath, "example.ts"),
            'const message = "staged carrot";\n'
        );

        execFileSync("git", ["add", "example.ts"], {
            cwd: repositoryPath
        });

        const changes = await getGitChanges(repositoryPath);

        expect(changes.stagedDiff).toContain("staged carrot");
        expect(changes.unstagedDiff).toBe("");
    });

    it("detects untracked files", async () => {
        const newFile = join(repositoryPath, "new-feature.ts");

        writeFileSync(newFile, "export const carrot = true;\n");

        const changes = await getGitChanges(repositoryPath);

        expect(changes.untrackedFiles).toContain("new-feature.ts");
    });

});
