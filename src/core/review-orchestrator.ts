import type { LLMProvider } from "../ai/llm-provider.js";
import {
  resolveLLMProvider,
  type ProviderFactoryOptions,
  type ProviderMode
} from "../ai/provider-factory.js";
import {
  runCodeReview,
  type CodeReviewReport,
  type ReviewEngineInput,
  type ReviewEngineOptions
} from "../ai/review-engine.js";
import {
  buildReviewContext,
  type BuiltReviewContext
} from "../intelligence/context-builder.js";
import { extractFilesFromDiff } from "../ai/prompts/review-prompt.js";
import {
  collectGitChanges,
  type CollectedGitChanges
} from "../git/change-collector.js";
import {
  compileGitignorePatterns,
  isGitignored,
  scanRepository,
  type RepositoryScanResult,
  type ScanRepositoryOptions
} from "../repository/repository-scanner.js";

export type ReviewMode = "diff" | "all";

export interface ReviewOptions {
  mode: ReviewMode;
  repositoryPath: string;
  runAiReview?: boolean;
  includeContext?: boolean;
  useEmbeddings?: boolean;
  provider?: ProviderMode | LLMProvider;
  model?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  ollamaBaseUrl?: string;
  maxContextTokens?: number;
  timeoutMs?: number;
  ignorePaths?: string[];
  onProgress?: (message: string) => void;
}

export interface ReviewDependencies {
  collectChanges?: (repositoryPath: string) => Promise<CollectedGitChanges>;
  scanRepo?: (
    targetPath: string,
    options?: ScanRepositoryOptions
  ) => Promise<RepositoryScanResult>;
  resolveProvider?: (options?: ProviderFactoryOptions) => Promise<LLMProvider>;
  runReview?: (
    input: ReviewEngineInput,
    options: ReviewEngineOptions
  ) => Promise<CodeReviewReport>;
  buildContext?: typeof buildReviewContext;
}

export type ReviewResult =
  | {
      mode: "diff";
      repositoryPath: string;
      changes: CollectedGitChanges;
      hasChanges: boolean;
      report?: CodeReviewReport;
    }
  | {
      mode: "all";
      repositoryPath: string;
      scan: RepositoryScanResult;
      fileCount: number;
      report?: CodeReviewReport;
    };

function isLLMProviderInstance(
  value: ProviderMode | LLMProvider | undefined
): value is LLMProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.complete === "function"
  );
}

/**
 * Coordinates input collection and (optionally) AI code review for the selected
 * mode ("diff" for uncommitted Git changes or "all" for a full repository scan).
 */
export async function orchestrateReview(
  options: ReviewOptions,
  deps: ReviewDependencies = {}
): Promise<ReviewResult> {
  const collectChanges = deps.collectChanges ?? collectGitChanges;
  const scanRepo = deps.scanRepo ?? scanRepository;
  const resolveProvider = deps.resolveProvider ?? resolveLLMProvider;
  const runReview = deps.runReview ?? runCodeReview;
  const buildContext = deps.buildContext ?? buildReviewContext;

  let baseResult: ReviewResult;
  let reviewInput: ReviewEngineInput;

  if (options.mode === "diff") {
    options.onProgress?.("Collecting Git changes (staged, unstaged, untracked)...");
    const rawChanges = await collectChanges(options.repositoryPath);
    const ignoreMatchers = options.ignorePaths?.length
      ? compileGitignorePatterns(options.ignorePaths.join("\n"))
      : [];
    const changes =
      ignoreMatchers.length > 0
        ? {
            ...rawChanges,
            untrackedFiles: rawChanges.untrackedFiles.filter(
              (f) => !isGitignored(f.path, ignoreMatchers)
            )
          }
        : rawChanges;
    const resolvedDiffRoot = rawChanges.rootPath ?? options.repositoryPath;
    const hasChanges = Boolean(
      changes.stagedDiff ||
        changes.unstagedDiff ||
        changes.untrackedFiles.length > 0
    );

    baseResult = {
      mode: "diff",
      repositoryPath: resolvedDiffRoot,
      changes,
      hasChanges
    };

    reviewInput = {
      mode: "diff",
      repositoryPath: resolvedDiffRoot,
      changes
    };
  } else {
    options.onProgress?.("Scanning repository source files...");
    const scan = options.ignorePaths?.length
      ? await scanRepo(options.repositoryPath, {
          ignorePaths: options.ignorePaths
        })
      : await scanRepo(options.repositoryPath);

    baseResult = {
      mode: "all",
      repositoryPath: scan.rootPath,
      scan,
      fileCount: scan.files.length
    };

    reviewInput = {
      mode: "all",
      repositoryPath: scan.rootPath,
      scan
    };
  }

  if (!options.runAiReview) {
    return baseResult;
  }

  // Skip AI inference when there is nothing to review.
  if (
    (baseResult.mode === "diff" && !baseResult.hasChanges) ||
    (baseResult.mode === "all" && baseResult.fileCount === 0)
  ) {
    return baseResult;
  }

  const provider = isLLMProviderInstance(options.provider)
    ? options.provider
    : await resolveProvider({
        provider: options.provider,
        model: options.model,
        apiKey: options.apiKey,
        apiBaseUrl: options.apiBaseUrl,
        ollamaBaseUrl: options.ollamaBaseUrl,
        numCtx: options.maxContextTokens,
        timeoutMs: options.timeoutMs
      });

  let contextPrompt: string | undefined;
  if (options.includeContext || options.useEmbeddings) {
    options.onProgress?.("Building AST & dependency context...");
    const repoFiles =
      baseResult.mode === "all"
        ? baseResult.scan.files
        : (options.ignorePaths?.length
            ? await scanRepo(options.repositoryPath, {
                ignorePaths: options.ignorePaths
              })
            : await scanRepo(options.repositoryPath)
          ).files;

    const targetFiles =
      baseResult.mode === "all"
        ? repoFiles.map((f) => f.path)
        : Array.from(
            new Set([
              ...extractFilesFromDiff(baseResult.changes.stagedDiff),
              ...extractFilesFromDiff(baseResult.changes.unstagedDiff),
              ...baseResult.changes.untrackedFiles.map((f) => f.path)
            ])
          );

    const queryText =
      baseResult.mode === "diff"
        ? [
            baseResult.changes.stagedDiff,
            baseResult.changes.unstagedDiff,
            ...baseResult.changes.untrackedFiles.map((f) => f.content)
          ]
            .filter(Boolean)
            .join("\n")
        : undefined;

    const built: BuiltReviewContext = await buildContext({
      targetFiles,
      repositoryFiles: repoFiles,
      queryText,
      useEmbeddings: Boolean(options.useEmbeddings)
    });
    contextPrompt = built.contextPrompt || undefined;
  }

  const report = await runReview(reviewInput, {
    provider,
    model: options.model,
    maxContextTokens: options.maxContextTokens,
    timeoutMs: options.timeoutMs,
    contextPrompt,
    ...(options.ignorePaths?.length ? { ignorePaths: options.ignorePaths } : {}),
    onProgress: options.onProgress
  });

  return {
    ...baseResult,
    report
  };
}
