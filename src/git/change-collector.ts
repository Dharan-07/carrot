
import { getGitChanges } from "./diff-provider.js";
import { readUntrackedFiles, type UntrackedFile } from "./untracked-reader.js";

export interface CollectedGitChanges {
  unstagedDiff: string;
  stagedDiff: string;
  untrackedFiles: UntrackedFile[];
}

export async function collectGitChanges(
  repositoryPath: string
): Promise<CollectedGitChanges> {
  const gitChanges = await getGitChanges(repositoryPath);

  const untrackedFiles = await readUntrackedFiles(
    repositoryPath,
    gitChanges.untrackedFiles
  );

  return {
    unstagedDiff: gitChanges.unstagedDiff,
    stagedDiff: gitChanges.stagedDiff,
    untrackedFiles
  };
}
