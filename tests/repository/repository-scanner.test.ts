import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  discoverRepositoryPaths,
  discoverRepositoryRoot,
  scanRepository
} from "../../src/repository/repository-scanner.js";

function initGitRepo(repoPath: string): void {
  execFileSync("git", ["init"], { cwd: repoPath });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoPath
  });
  execFileSync("git", ["config", "user.name", "Carrot Test"], {
    cwd: repoPath
  });
}

describe("repository-scanner", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "carrot-scanner-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  describe("discoverRepositoryRoot", () => {
    it("discovers the Git root even from a nested subdirectory", async () => {
      initGitRepo(tempDir);
      const nested = join(tempDir, "src", "nested");
      mkdirSync(nested, { recursive: true });

      const root = await discoverRepositoryRoot(nested);
      expect(root).toBe(realpathSync.native(tempDir));
    });

    it("falls back to the resolved directory for a non-Git folder", async () => {
      const root = await discoverRepositoryRoot(tempDir);
      expect(root).toBe(realpathSync.native(tempDir));
    });

    it("throws when the target path is a file instead of a directory", async () => {
      const filePath = join(tempDir, "file.ts");
      writeFileSync(filePath, "export const x = 1;\n");

      await expect(discoverRepositoryRoot(filePath)).rejects.toThrow(
        "Target path is not a directory"
      );
    });
  });

  describe("scanRepository", () => {
    it("recursively scans eligible source files and ignores node_modules, dist, build, and .git", async () => {
      initGitRepo(tempDir);

      mkdirSync(join(tempDir, "src", "utils"), { recursive: true });
      mkdirSync(join(tempDir, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(tempDir, "dist"), { recursive: true });
      mkdirSync(join(tempDir, "build"), { recursive: true });

      writeFileSync(join(tempDir, "src", "index.ts"), "export const main = 1;\n");
      writeFileSync(join(tempDir, "src", "utils", "math.ts"), "export const add = (a: number, b: number) => a + b;\n");
      writeFileSync(join(tempDir, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
      writeFileSync(join(tempDir, "dist", "index.js"), "export const main = 1;\n");
      writeFileSync(join(tempDir, "build", "output.ts"), "export const built = true;\n");

      const result = await scanRepository(tempDir);

      expect(result.rootPath).toBe(realpathSync.native(tempDir));
      expect(result.files).toEqual([
        {
          path: "src/index.ts",
          content: "export const main = 1;\n"
        },
        {
          path: "src/utils/math.ts",
          content: "export const add = (a: number, b: number) => a + b;\n"
        }
      ]);
    });

    it("respects .gitignore in a Git repository", async () => {
      initGitRepo(tempDir);

      writeFileSync(join(tempDir, ".gitignore"), "ignored.ts\nsecret/\n*.log\n");
      mkdirSync(join(tempDir, "secret"), { recursive: true });

      writeFileSync(join(tempDir, "kept.ts"), "export const kept = true;\n");
      writeFileSync(join(tempDir, "ignored.ts"), "export const ignored = true;\n");
      writeFileSync(join(tempDir, "secret", "keys.ts"), "export const key = '123';\n");

      const result = await scanRepository(tempDir);

      expect(result.files.map((f) => f.path)).toEqual(["kept.ts"]);
    });

    it("respects .gitignore and ignores build dirs in a non-Git directory fallback", async () => {
      writeFileSync(join(tempDir, ".gitignore"), "ignored-dir/\n*.tmp.ts\n");
      mkdirSync(join(tempDir, "ignored-dir"), { recursive: true });
      mkdirSync(join(tempDir, "node_modules", "dep"), { recursive: true });
      mkdirSync(join(tempDir, "src"), { recursive: true });

      writeFileSync(join(tempDir, "src", "app.ts"), "export const app = true;\n");
      writeFileSync(join(tempDir, "src", "scratch.tmp.ts"), "export const tmp = true;\n");
      writeFileSync(join(tempDir, "ignored-dir", "hidden.ts"), "export const hidden = true;\n");
      writeFileSync(join(tempDir, "node_modules", "dep", "index.ts"), "export const dep = true;\n");

      const result = await scanRepository(tempDir);

      expect(result.files).toEqual([
        {
          path: "src/app.ts",
          content: "export const app = true;\n"
        }
      ]);
    });

    it("filters unsupported extensions, lockfiles, oversized files, and binary files", async () => {
      initGitRepo(tempDir);

      writeFileSync(join(tempDir, "valid.ts"), "export const ok = true;\n");
      writeFileSync(join(tempDir, "package-lock.json"), '{"lockfileVersion": 3}');
      writeFileSync(join(tempDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(join(tempDir, "vendor.min.js"), "console.log(1);");
      writeFileSync(join(tempDir, "types.d.ts"), "export type X = string;");
      writeFileSync(join(tempDir, "image.png"), "png-data");
      writeFileSync(join(tempDir, "huge.ts"), "a".repeat(1024 * 1024 + 1));
      writeFileSync(join(tempDir, "binary.ts"), Buffer.from([0, 1, 2, 3]));

      const discovered = await discoverRepositoryPaths(tempDir);
      expect(discovered.paths).toEqual(["binary.ts", "huge.ts", "valid.ts"]);

      const result = await scanRepository(tempDir);

      expect(result.files).toEqual([
        {
          path: "valid.ts",
          content: "export const ok = true;\n"
        }
      ]);
    });

    it("handles deleted or inaccessible files gracefully", async () => {
      initGitRepo(tempDir);

      writeFileSync(join(tempDir, "kept.ts"), "export const ok = true;\n");
      writeFileSync(join(tempDir, "vanished.ts"), "export const gone = true;\n");
      execFileSync("git", ["add", "."], { cwd: tempDir });
      execFileSync("git", ["commit", "-m", "Add files"], { cwd: tempDir });

      // Remove from disk without staging deletion so git ls-files still lists it
      rmSync(join(tempDir, "vanished.ts"));

      const result = await scanRepository(tempDir);

      expect(result.files).toEqual([
        {
          path: "kept.ts",
          content: "export const ok = true;\n"
        }
      ]);
    });
  });
});
