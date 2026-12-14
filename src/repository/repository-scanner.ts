import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import {
  isAllowedFile,
  readSafeSourceFile,
  type SourceFile
} from "../utils/safe-file-reader.js";

const execFileAsync = promisify(execFile);

export type ScannedFile = SourceFile;

export interface RepositoryScanResult {
  rootPath: string;
  files: ScannedFile[];
}

export interface ScanRepositoryOptions {
  maxFileSizeBytes?: number;
  ignorePaths?: string[];
}

const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  ".git"
]);

function normalizeToPosix(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function hasIgnoredSegment(relativePath: string): boolean {
  const segments = normalizeToPosix(relativePath).split("/");
  return segments.some((segment) => IGNORED_DIRECTORIES.has(segment));
}

export function compileGitignorePatterns(content: string): RegExp[] {
  const patterns: RegExp[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/\0/g, "").trim();
    if (!line || line.length > 512 || line.startsWith("#") || line.startsWith("!")) {
      continue;
    }

    const anchored = line.startsWith("/");
    const dirOnly = line.endsWith("/");
    const trimmed = line.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!trimmed) {
      continue;
    }

    const escaped = trimmed
      .replace(/\*+/g, (stars) => (stars.length > 1 ? "**" : "*"))
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "__DOUBLE_STAR__")
      .replace(/\*/g, "[^/]*")
      .replace(/__DOUBLE_STAR__/g, ".*")
      .replace(/\?/g, "[^/]");

    const prefix = anchored || trimmed.includes("/") ? "^" : "(?:^|/)";
    const suffix = dirOnly ? "(?:/|$)" : "(?:/.*)?$";
    patterns.push(new RegExp(`${prefix}${escaped}${suffix}`));
  }

  return patterns;
}

async function loadGitignoreMatchers(rootPath: string): Promise<RegExp[]> {
  try {
    const content = await readFile(join(rootPath, ".gitignore"), "utf8");
    return compileGitignorePatterns(content);
  } catch {
    return [];
  }
}

export function isGitignored(relativePath: string, matchers: RegExp[]): boolean {
  const posixPath = normalizeToPosix(relativePath);
  return matchers.some((pattern) => pattern.test(posixPath));
}

async function walkDirectoryFallback(
  rootPath: string,
  currentDir: string,
  gitignoreMatchers: RegExp[],
  collectedPaths: string[]
): Promise<void> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    // Skip inaccessible directories.
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }

    const fullPath = join(currentDir, entry.name);
    const relPath = normalizeToPosix(relative(rootPath, fullPath));

    if (hasIgnoredSegment(relPath) || isGitignored(relPath, gitignoreMatchers)) {
      continue;
    }

    if (entry.isDirectory()) {
      await walkDirectoryFallback(rootPath, fullPath, gitignoreMatchers, collectedPaths);
    } else if (entry.isFile()) {
      collectedPaths.push(relPath);
    }
  }
}

async function listCandidateFiles(rootPath: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd: rootPath, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 }
    );

    return stdout
      .split("\0")
      .filter(Boolean)
      .map(normalizeToPosix)
      .filter((filePath) => !hasIgnoredSegment(filePath));
  } catch {
    const gitignoreMatchers = await loadGitignoreMatchers(rootPath);
    const collectedPaths: string[] = [];
    await walkDirectoryFallback(rootPath, rootPath, gitignoreMatchers, collectedPaths);
    return collectedPaths;
  }
}

/**
 * Discovers the repository root for `targetPath` using Git if available,
 * otherwise resolving `targetPath` itself.
 */
export async function discoverRepositoryRoot(targetPath: string): Promise<string> {
  const info = await stat(targetPath);
  if (!info.isDirectory()) {
    throw new Error(`Target path is not a directory: ${targetPath}`);
  }

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: targetPath, encoding: "utf8" }
    );
    return await realpath(stdout.trim());
  } catch {
    return await realpath(targetPath);
  }
}

/**
 * Discovers eligible candidate file paths without loading their contents into memory.
 */
export async function discoverRepositoryPaths(
  targetPath: string,
  ignorePaths: string[] = []
): Promise<{ rootPath: string; paths: string[] }> {
  const rootPath = await discoverRepositoryRoot(targetPath);
  const customMatchers =
    ignorePaths.length > 0
      ? compileGitignorePatterns(ignorePaths.join("\n"))
      : [];
  const candidatePaths = (await listCandidateFiles(rootPath))
    .filter(
      (filePath) =>
        isAllowedFile(filePath) &&
        (customMatchers.length === 0 || !isGitignored(filePath, customMatchers))
    )
    .sort((a, b) => a.localeCompare(b));

  return { rootPath, paths: candidatePaths };
}

/**
 * Scans a repository and returns all eligible, safely readable source files.
 */
export async function scanRepository(
  targetPath: string,
  options: ScanRepositoryOptions = {}
): Promise<RepositoryScanResult> {
  const { rootPath, paths } = await discoverRepositoryPaths(
    targetPath,
    options.ignorePaths
  );

  const files: ScannedFile[] = [];

  for (const filePath of paths) {
    const file = await readSafeSourceFile(rootPath, filePath, options);
    if (file !== null) {
      files.push(file);
    }
  }

  return {
    rootPath,
    files
  };
}
