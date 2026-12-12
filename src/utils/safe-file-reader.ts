import { lstat, readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

export interface SourceFile {
  path: string;
  content: string;
}

export const MAX_FILE_SIZE = 1 * 1024 * 1024; // 1 MB

export const ALLOWED_EXTENSIONS = new Set([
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

/**
 * Checks whether the file extension is in the supported source-file allowlist.
 */
export function isAllowedFile(filePath: string): boolean {
  return ALLOWED_EXTENSIONS.has(extname(filePath).toLowerCase());
}

/**
 * Checks whether `target` resolves strictly inside `directory` (prevents path traversal).
 */
export function isInsideDirectory(directory: string, target: string): boolean {
  const relativePath = relative(directory, target);

  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

/**
 * Safely reads a single source file inside `rootDir`, enforcing extension allowlist,
 * path-traversal/symlink checks, size limits, and binary-file rejection.
 * Returns `null` if the file is ineligible or cannot be safely read.
 */
export async function readSafeSourceFile(
  rootDir: string,
  filePath: string
): Promise<SourceFile | null> {
  if (!isAllowedFile(filePath)) {
    return null;
  }

  const absolutePath = resolve(rootDir, filePath);

  if (!isInsideDirectory(rootDir, absolutePath)) {
    return null;
  }

  try {
    const fileInfo = await lstat(absolutePath);

    // Reject symbolic links and non-regular files.
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) {
      return null;
    }

    // Resolve the actual path to prevent parent-directory symlink escapes.
    const actualPath = await realpath(absolutePath);

    if (!isInsideDirectory(rootDir, actualPath)) {
      return null;
    }

    if (fileInfo.size > MAX_FILE_SIZE) {
      return null;
    }

    const content = await readFile(actualPath);

    // Check actual bytes too, in case the file changed after lstat.
    if (content.length > MAX_FILE_SIZE) {
      return null;
    }

    // Basic binary-file detection.
    if (content.includes(0)) {
      return null;
    }

    return {
      path: filePath,
      content: content.toString("utf8")
    };
  } catch {
    // Skip files that cannot safely be accessed.
    return null;
  }
}
