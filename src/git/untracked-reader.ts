
import {
  lstat,
  realpath,
  readFile
} from "node:fs/promises";

import {
  resolve,
  relative,
  isAbsolute,
  extname,
  sep
} from "node:path";

export interface UntrackedFile {
  path: string;
  content: string;
}

const MAX_FILE_SIZE = 1 * 1024 * 1024; // 1 MB

const ALLOWED_EXTENSIONS = new Set([
  ".ts",
  ".js",
  ".tsx",
  ".jsx",
  ".json",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".sol",
  ".md",
  ".yaml",
  ".yml"
]);

function isAllowedFile(filePath: string): boolean {
  return ALLOWED_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function isInsideDirectory(
  directory: string,
  target: string
): boolean {
  const relativePath = relative(directory, target);

  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

export async function readUntrackedFiles(
  repositoryPath: string,
  untrackedPaths: string[]
): Promise<UntrackedFile[]> {
  const repositoryRoot = await realpath(repositoryPath);

  const results: UntrackedFile[] = [];

  for (const filePath of untrackedPaths) {
    if (!isAllowedFile(filePath)) {
      continue;
    }

    const absolutePath = resolve(repositoryRoot, filePath);

    if (!isInsideDirectory(repositoryRoot, absolutePath)) {
      continue;
    }

    try {
      const fileInfo = await lstat(absolutePath);

      // Reject symbolic links and non-regular files.
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) {
        continue;
      }

      // Resolve the actual path to prevent parent-directory symlink escapes.
      const actualPath = await realpath(absolutePath);

      if (!isInsideDirectory(repositoryRoot, actualPath)) {
        continue;
      }

      if (fileInfo.size > MAX_FILE_SIZE) {
        continue;
      }

      const content = await readFile(actualPath);

      // Check actual bytes too, in case the file changed after lstat.
      if (content.length > MAX_FILE_SIZE) {
        continue;
      }

      // Basic binary-file detection.
      if (content.includes(0)) {
        continue;
      }

      results.push({
        path: filePath,
        content: content.toString("utf8")
      });
    } catch {
      // Skip files that cannot safely be accessed.
      continue;
    }
  }

  return results;
}
