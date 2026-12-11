
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function getGitDiff(
  repositoryPath: string
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["diff", "HEAD", "--no-ext-diff", "--unified=3"],
      {
        cwd: repositoryPath,
        maxBuffer: 10 * 1024 * 1024,
        encoding: "utf8"
      }
    );

    return stdout;
  } catch (error) {
    throw new Error(
      `Failed to retrieve Git diff: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

