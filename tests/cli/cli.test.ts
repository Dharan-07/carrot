import { describe, it, expect, vi } from "vitest";
import { resolve } from "node:path";
import {
  createCliProgram,
  resolveReviewMode
} from "../../src/cli/index.js";

describe("resolveReviewMode", () => {
  it("returns 'diff' when --diff is specified", () => {
    expect(resolveReviewMode({ diff: true })).toBe("diff");
  });

  it("returns 'all' when --all is specified", () => {
    expect(resolveReviewMode({ all: true })).toBe("all");
  });

  it("throws when neither --diff nor --all is specified", () => {
    expect(() => resolveReviewMode({})).toThrow(
      "Specify a review mode: --diff or --all."
    );
  });

  it("throws when both --diff and --all are specified", () => {
    expect(() => resolveReviewMode({ diff: true, all: true })).toThrow(
      "Cannot use --diff and --all together."
    );
  });
});

describe("carrot CLI", () => {
  it("runs review --diff and prints summary when changes exist", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    let exitCode = 0;

    const orchestrate = vi.fn().mockImplementation(async (opts) => {
      opts.onProgress?.("Collecting Git changes...");
      return {
        mode: "diff",
        repositoryPath: opts.repositoryPath,
        changes: {
          stagedDiff: "diff",
          unstagedDiff: "",
          untrackedFiles: [{ path: "new.ts", content: "x" }]
        },
        hasChanges: true
      };
    });

    const program = createCliProgram({
      orchestrate,
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
      setExitCode: (code) => {
        exitCode = code;
      }
    });

    await program.parseAsync(["node", "carrot", "review", "--diff", "--path", "."]);

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "diff",
        repositoryPath: resolve(".")
      })
    );
    expect(logs).toContain("Collecting Git changes...");
    expect(logs.some((line) => line.includes("staged=yes, unstaged=no, untracked=1 file(s)."))).toBe(true);
  });

  it("runs review --diff and prints clean message when no changes exist", async () => {
    const logs: string[] = [];
    const orchestrate = vi.fn().mockResolvedValue({
      mode: "diff",
      repositoryPath: resolve("."),
      changes: {
        stagedDiff: "",
        unstagedDiff: "",
        untrackedFiles: []
      },
      hasChanges: false
    });

    const program = createCliProgram({
      orchestrate,
      log: (msg) => logs.push(msg),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync(["node", "carrot", "review", "--diff"]);

    expect(logs).toContain("No Git changes found (staged, unstaged, or untracked).");
  });

  it("runs review --all and prints scanned file count", async () => {
    const logs: string[] = [];
    const orchestrate = vi.fn().mockResolvedValue({
      mode: "all",
      repositoryPath: resolve("./repo"),
      scan: { rootPath: resolve("./repo"), files: [] },
      fileCount: 12
    });

    const program = createCliProgram({
      orchestrate,
      log: (msg) => logs.push(msg),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync(["node", "carrot", "review", "--all", "--path", "./repo"]);

    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "all",
        repositoryPath: resolve("./repo")
      })
    );
    expect(logs).toContain(
      `Scanned 12 eligible source file(s) in ${resolve("./repo")}.`
    );
  });

  it("logs error and sets exitCode=1 when mode flags are missing or conflicting", async () => {
    const errors: string[] = [];
    let exitCode = 0;

    const program = createCliProgram({
      orchestrate: vi.fn(),
      log: vi.fn(),
      error: (msg) => errors.push(msg),
      setExitCode: (code) => {
        exitCode = code;
      }
    });

    await program.parseAsync(["node", "carrot", "review"]);

    expect(exitCode).toBe(1);
    expect(errors).toEqual(["Error: Specify a review mode: --diff or --all."]);
  });
});
