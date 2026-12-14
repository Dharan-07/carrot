
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export interface GitChanges {
  rootPath: string;
  unstagedDiff: string;
  stagedDiff: string;
  untrackedFiles: string[];
}

export async function getGitChanges(
  repositoryPath: string
): Promise<GitChanges> {
  try {
    const { stdout: topLevelRaw } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: repositoryPath, encoding: "utf8" }
    );
    const rootPath = await realpath(topLevelRaw.trim());

    const [unstaged, staged, untracked] = await Promise.all([
      execFileAsync(
        "git",
        ["diff", "--no-ext-diff", "--unified=3"],
        { cwd: rootPath, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES }
      ),

      execFileAsync(
        "git",
        ["diff", "--cached", "--no-ext-diff", "--unified=3"],
        { cwd: rootPath, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES }
      ),

      execFileAsync(
        "git",
        ["ls-files", "--others", "--exclude-standard", "-z"],
        { cwd: rootPath, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES }
      )
    ]);

    return {
      rootPath,
      unstagedDiff: unstaged.stdout,
      stagedDiff: staged.stdout,
      untrackedFiles: untracked.stdout
        .split("\0")
        .filter(Boolean)
    };
  } catch (error) {
    throw new Error("Failed to retrieve Git changes", {
      cause: error
    });
  }
}
