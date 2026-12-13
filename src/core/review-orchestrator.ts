import {
  collectGitChanges,
  type CollectedGitChanges
} from "../git/change-collector.js";
import {
  scanRepository,
  type RepositoryScanResult
} from "../repository/repository-scanner.js";

export type ReviewMode = "diff" | "all";

export interface ReviewOptions {
  mode: ReviewMode;
  repositoryPath: string;
  onProgress?: (message: string) => void;
}

export interface ReviewDependencies {
  collectChanges?: (repositoryPath: string) => Promise<CollectedGitChanges>;
  scanRepo?: (targetPath: string) => Promise<RepositoryScanResult>;
}

export type ReviewResult =
  | {
      mode: "diff";
      repositoryPath: string;
      changes: CollectedGitChanges;
      hasChanges: boolean;
    }
  | {
      mode: "all";
      repositoryPath: string;
      scan: RepositoryScanResult;
      fileCount: number;
    };

/**
 * Coordinates input collection for a code review based on the selected mode
 * ("diff" for uncommitted Git changes or "all" for a full repository scan).
 */
export async function orchestrateReview(
  options: ReviewOptions,
  deps: ReviewDependencies = {}
): Promise<ReviewResult> {
  const collectChanges = deps.collectChanges ?? collectGitChanges;
  const scanRepo = deps.scanRepo ?? scanRepository;

  if (options.mode === "diff") {
    options.onProgress?.("Collecting Git changes (staged, unstaged, untracked)...");
    const changes = await collectChanges(options.repositoryPath);
    const hasChanges = Boolean(
      changes.stagedDiff ||
        changes.unstagedDiff ||
        changes.untrackedFiles.length > 0
    );

    return {
      mode: "diff",
      repositoryPath: options.repositoryPath,
      changes,
      hasChanges
    };
  }

  options.onProgress?.("Scanning repository source files...");
  const scan = await scanRepo(options.repositoryPath);

  return {
    mode: "all",
    repositoryPath: scan.rootPath,
    scan,
    fileCount: scan.files.length
  };
}
