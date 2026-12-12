
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitChanges {
  unstagedDiff: string;
  stagedDiff: string;
  untrackedFiles: string[];
}

export async function getGitChanges(
  repositoryPath: string
): Promise<GitChanges> {
  try {
    const [unstaged, staged, untracked] = await Promise.all([
      execFileAsync(
        "git",
        ["diff", "--no-ext-diff", "--unified=3"],
        { cwd: repositoryPath, encoding: "utf8" }
      ),

      execFileAsync(
        "git",
        ["diff", "--cached", "--no-ext-diff", "--unified=3"],
        { cwd: repositoryPath, encoding: "utf8" }
      ),

      execFileAsync(
        "git",
        ["ls-files", "--others", "--exclude-standard", "-z"],
        { cwd: repositoryPath, encoding: "utf8" }
      )
    ]);

    return {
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
