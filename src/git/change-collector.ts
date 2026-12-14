
import { getGitChanges } from "./diff-provider.js";
import { readUntrackedFiles, type UntrackedFile } from "./untracked-reader.js";

export interface CollectedGitChanges {
  rootPath?: string;
  unstagedDiff: string;
  stagedDiff: string;
  untrackedFiles: UntrackedFile[];
}

export async function collectGitChanges(
  repositoryPath: string
): Promise<CollectedGitChanges> {
  const gitChanges = await getGitChanges(repositoryPath);
  const rootPath = gitChanges.rootPath ?? repositoryPath;

  const untrackedFiles = await readUntrackedFiles(
    rootPath,
    gitChanges.untrackedFiles
  );

  return {
    rootPath,
    unstagedDiff: gitChanges.unstagedDiff,
    stagedDiff: gitChanges.stagedDiff,
    untrackedFiles
  };
}
