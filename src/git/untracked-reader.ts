import { realpath } from "node:fs/promises";
import { readSafeSourceFile, type SourceFile } from "../utils/safe-file-reader.js";

export type UntrackedFile = SourceFile;

export async function readUntrackedFiles(
  repositoryPath: string,
  untrackedPaths: string[]
): Promise<UntrackedFile[]> {
  const repositoryRoot = await realpath(repositoryPath);
  const results: UntrackedFile[] = [];

  for (const filePath of untrackedPaths) {
    const file = await readSafeSourceFile(repositoryRoot, filePath);
    if (file !== null) {
      results.push(file);
    }
  }

  return results;
}
