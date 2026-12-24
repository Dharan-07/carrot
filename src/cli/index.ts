#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import { validateHttpBaseUrl } from "../ai/http-utils.js";
import type { LLMProvider } from "../ai/llm-provider.js";
import {
  resolveLLMProvider,
  type ProviderFactoryOptions,
  type ProviderMode
} from "../ai/provider-factory.js";
import {
  clearCarrotConfig,
  getDefaultConfigPath,
  loadCarrotConfig,
  loadProjectConfig,
  maskApiKey,
  resolveEffectiveConfig,
  saveCarrotConfig,
  type CarrotConfig
} from "../config/carrot-config.js";
import {
  createLogger,
  maskSensitiveText,
  resolveLogLevel,
  stripTerminalControlChars,
  type Logger
} from "../utils/logger.js";
import {
  orchestrateReview,
  type ReviewMode
} from "../core/review-orchestrator.js";
import { extractFilesFromDiff } from "../ai/prompts/review-prompt.js";
import { collectGitChanges } from "../git/change-collector.js";
import { detectAstLanguage } from "../intelligence/ast-analyzer.js";
import { formatJsonReport } from "../output/json-reporter.js";
import { formatTerminalReport } from "../output/terminal-reporter.js";
import { discoverRepositoryRoot, scanRepository } from "../repository/repository-scanner.js";
import {
  runAutonomousTestEngineer,
  type AutonomousTestOptions,
  type AutonomousTestReport
} from "../testing/test-evaluator.js";
import {
  analyzeRepositoryCoverageGaps,
  isTestFilePath,
  resolveDefaultTestPath,
  type CoverageGapAnalysis
} from "../testing/test-generator.js";
import { isInsideDirectory, readSafeSourceFile } from "../utils/safe-file-reader.js";
import {
  detectApiPresetFromKey,
  inferProviderFromModel,
  promptProviderSelection,
  type PromptSelectionInput,
  type PromptSelectionResult
} from "./interactive-prompt.js";

export type OutputFormat = "terminal" | "json";

export interface ReviewCommandOptions {
  diff?: boolean;
  all?: boolean;
  path?: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  numCtx?: string;
  timeout?: string;
  format?: string;
  out?: string;
  collectOnly?: boolean;
  chooseModel?: boolean;
  context?: boolean;
  embeddings?: boolean;
}

export interface TestCommandOptions {
  file?: string;
  diff?: boolean;
  all?: boolean;
  gapsOnly?: boolean;
  limit?: string;
  path?: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  numCtx?: string;
  timeout?: string;
  out?: string;
  write?: boolean;
  force?: boolean;
  run?: boolean;
  mutate?: boolean;
  coverage?: boolean;
  format?: string;
  chooseModel?: boolean;
}

export type TestTargetMode = "file" | "diff" | "all";

export interface ConfigSetCommandOptions {
  provider?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  apiModel?: string;
  ollamaModel?: string;
  ollamaBaseUrl?: string;
  numCtx?: string;
}

export interface CliDependencies {
  orchestrate?: typeof orchestrateReview;
  collectChanges?: typeof collectGitChanges;
  scanRepo?: typeof scanRepository;
  runTestEngineer?: (
    options: AutonomousTestOptions
  ) => Promise<AutonomousTestReport>;
  resolveProvider?: (options?: ProviderFactoryOptions) => Promise<LLMProvider>;
  writeOutputFile?: (path: string, content: string) => Promise<void>;
  readSourceFile?: (path: string) => Promise<string>;
  promptProvider?: (input: PromptSelectionInput) => Promise<PromptSelectionResult>;
  loadConfig?: () => Promise<CarrotConfig>;
  saveConfig?: (updates: Partial<CarrotConfig>) => Promise<CarrotConfig>;
  clearConfig?: () => Promise<void>;
  logger?: Logger;
  isInteractive?: boolean;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  error?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

const VALID_PROVIDERS = new Set<ProviderMode>([
  "auto",
  "ollama",
  "api",
  "openai",
  "openai-compatible"
]);

/**
 * Validates mutually exclusive review mode flags (--diff vs --all).
 */
export function resolveReviewMode(options: ReviewCommandOptions): ReviewMode {
  if (options.diff && options.all) {
    throw new Error(
      "Cannot use --diff and --all together. Choose one review mode."
    );
  }

  if (!options.diff && !options.all) {
    throw new Error("Specify a review mode: --diff or --all.");
  }

  return options.diff ? "diff" : "all";
}

export function resolveTestTargetMode(
  options: Pick<TestCommandOptions, "file" | "diff" | "all">
): TestTargetMode {
  const count =
    (options.file ? 1 : 0) + (options.diff ? 1 : 0) + (options.all ? 1 : 0);

  if (count === 0) {
    throw new Error("Specify a test target: --file <path>, --diff, or --all.");
  }
  if (count > 1) {
    throw new Error("Use only one target flag: --file, --diff, or --all.");
  }
  if (options.file) {
    return "file";
  }
  return options.diff ? "diff" : "all";
}

export function resolveOutputFormat(format?: string): OutputFormat {
  const value = (format ?? "terminal").trim().toLowerCase();
  if (value === "terminal" || value === "json") {
    return value;
  }
  throw new Error(`Invalid output format "${format}". Expected "terminal" or "json".`);
}

export function resolveProviderOption(provider?: string): ProviderMode {
  const value = (provider ?? "auto").trim().toLowerCase() as ProviderMode;
  if (VALID_PROVIDERS.has(value)) {
    return value;
  }
  throw new Error(
    `Invalid provider "${provider}". Expected one of: auto, ollama, api.`
  );
}

export function parsePositiveIntOption(
  raw: string | undefined,
  flagName: string
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${flagName} must be a positive integer, got "${raw}".`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${flagName} must be a positive integer, got "${raw}".`);
  }
  if (flagName === "--timeout" && parsed > 2_147_483_647) {
    throw new Error(`${flagName} must be <= 2147483647 ms, got "${raw}".`);
  }
  return parsed;
}

async function resolveNonClobberingTestPath(
  repoRoot: string,
  targetFilePath: string,
  existingTestPaths: Set<string>,
  force?: boolean
): Promise<string | undefined> {
  if (force) {
    return undefined;
  }
  const defaultPath = resolveDefaultTestPath(targetFilePath);
  const exists =
    existingTestPaths.has(defaultPath) ||
    Boolean(await stat(resolve(repoRoot, defaultPath)).catch(() => null));
  if (!exists) {
    return undefined;
  }
  return defaultPath.replace(/\.test\.ts$/i, ".generated.test.ts");
}

function getPackageVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("../../package.json") as {
      version?: unknown;
      versionName?: unknown;
    };
    const ver =
      typeof pkg.version === "string" && pkg.version.trim()
        ? pkg.version.trim()
        : "1.0.0";
    const name =
      typeof pkg.versionName === "string" && pkg.versionName.trim()
        ? pkg.versionName.trim()
        : "";
    return name ? `${ver} (${name})` : ver;
  } catch {
    return "1.0.0";
  }
}

/**
 * Builds the Commander CLI program with injectable dependencies for testing.
 */
export function createCliProgram(deps: CliDependencies = {}): Command {
  const env = deps.env ?? process.env;
  const configPath = getDefaultConfigPath(env);

  const orchestrate = deps.orchestrate ?? orchestrateReview;
  const collectChanges = deps.collectChanges ?? collectGitChanges;
  const scanRepo = deps.scanRepo ?? scanRepository;
  const runTestEngineer = deps.runTestEngineer ?? runAutonomousTestEngineer;
  const resolveProvider = deps.resolveProvider ?? resolveLLMProvider;
  const writeOutputFile =
    deps.writeOutputFile ??
    (async (filePath: string, content: string) => {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, content, "utf8");
    });
  const readSourceFile =
    deps.readSourceFile ??
    (async (filePath: string) => readFile(filePath, "utf8"));
  const loadConfig = deps.loadConfig ?? (() => loadCarrotConfig(configPath));
  const saveConfig =
    deps.saveConfig ??
    ((updates: Partial<CarrotConfig>) => saveCarrotConfig(updates, configPath));
  const clearConfig = deps.clearConfig ?? (() => clearCarrotConfig(configPath));
  const promptProvider =
    deps.promptProvider ??
    ((input: PromptSelectionInput) =>
      promptProviderSelection(input, { saveConfig }));
  const isInteractive =
    deps.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const setExitCode =
    deps.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });
  const cliLogger =
    deps.logger ??
    createLogger({ level: resolveLogLevel(undefined, env) });

  const program = new Command();

  program
    .name("carrot")
    .description("Local AI Code Reviewer & Autonomous Test Engineer")
    .version(getPackageVersion());

  async function resolveCliProviderSettings(options: {
    provider?: string;
    model?: string;
    apiKey?: string;
    apiBaseUrl?: string;
    numCtx?: string;
    timeout?: string;
    collectOnly?: boolean;
    chooseModel?: boolean;
    projectRoot?: string;
  }) {
    const userConfig = await loadConfig();
    const projectConfig = options.projectRoot
      ? await loadProjectConfig(options.projectRoot)
      : {};
    const savedConfig = resolveEffectiveConfig(userConfig, projectConfig);
    const maxContextTokens =
      parsePositiveIntOption(options.numCtx, "--num-ctx") ?? savedConfig.numCtx;
    const timeoutMs =
      parsePositiveIntOption(options.timeout, "--timeout") ??
      savedConfig.timeoutMs;

    let provider: ProviderMode;
    let model = options.model;
    let apiKey =
      options.apiKey ??
      env.CARROT_API_KEY ??
      env.OPENAI_API_KEY ??
      savedConfig.apiKey;
    let apiBaseUrl =
      options.apiBaseUrl ??
      env.CARROT_API_BASE_URL ??
      env.OPENAI_BASE_URL ??
      savedConfig.apiBaseUrl;

    const explicitProvider =
      options.provider ??
      env.CARROT_PROVIDER ??
      savedConfig.defaultProvider ??
      inferProviderFromModel(options.model, Boolean(apiKey));

    if (options.chooseModel && !options.collectOnly && isInteractive) {
      const selected = await promptProvider({
        model: options.model,
        apiKey: options.apiKey,
        apiBaseUrl: options.apiBaseUrl,
        savedConfig: {
          ...savedConfig,
          apiModel: undefined,
          ollamaModel: undefined
        },
        env
      });
      provider = selected.provider;
      model = selected.model ?? model;
      apiKey = selected.apiKey ?? apiKey;
      apiBaseUrl = selected.apiBaseUrl ?? apiBaseUrl;
    } else if (explicitProvider) {
      provider = resolveProviderOption(explicitProvider);
      model =
        model ??
        (provider === "ollama"
          ? savedConfig.ollamaModel
          : savedConfig.apiModel);
    } else if (!options.collectOnly && isInteractive) {
      const selected = await promptProvider({
        model: options.model,
        apiKey: options.apiKey,
        apiBaseUrl: options.apiBaseUrl,
        savedConfig,
        env
      });
      provider = selected.provider;
      model = selected.model ?? model;
      apiKey = selected.apiKey ?? apiKey;
      apiBaseUrl = selected.apiBaseUrl ?? apiBaseUrl;
    } else {
      provider = "auto";
    }

    return {
      provider,
      model,
      apiKey,
      apiBaseUrl,
      ollamaBaseUrl: env.OLLAMA_BASE_URL ?? savedConfig.ollamaBaseUrl,
      maxContextTokens,
      timeoutMs,
      savedConfig
    };
  }

  program
    .command("review")
    .description("Review uncommitted Git changes or the full repository")
    .option("--diff", "Review staged, unstaged, and untracked Git changes")
    .option("--all", "Scan and review all eligible source files in the repository")
    .option("-p, --path <directory>", "Target repository path", process.cwd())
    .option(
      "--provider <mode>",
      "AI provider: auto, ollama, or api (prompts interactively when omitted)"
    )
    .option("-m, --model <name>", "Override model name (e.g. qwen2.5-coder:3b)")
    .option("--api-key <key>", "API key for third-party API provider")
    .option("--api-base-url <url>", "Base URL for third-party API")
    .option("--num-ctx <tokens>", "Context window size in tokens (e.g. 4096 or 8192)")
    .option("--timeout <ms>", "Request timeout in milliseconds (default 120000)")
    .option("-f, --format <format>", "Output format: terminal or json", "terminal")
    .option("-o, --out <file>", "Write the report to a file")
    .option("--collect-only", "Collect changes/files without running AI inference")
    .option("--choose-model", "Re-open the interactive model selector even when a model is saved")
    .option("--context", "Include AST and file dependency context in review prompts")
    .option("--embeddings", "Enable nomic-embed-text semantic context retrieval")
    .action(async (options: ReviewCommandOptions) => {
      try {
        const mode = resolveReviewMode(options);
        const format = resolveOutputFormat(options.format);
        const rawBasePath = resolve(options.path ?? process.cwd());
        const basePath = await realpath(rawBasePath).catch(() => rawBasePath);
        const repositoryPath = await discoverRepositoryRoot(basePath).catch(
          () => basePath
        );
        const {
          provider,
          model,
          apiKey,
          apiBaseUrl,
          ollamaBaseUrl,
          maxContextTokens,
          timeoutMs,
          savedConfig
        } = await resolveCliProviderSettings({
          ...options,
          projectRoot: repositoryPath
        });

        cliLogger.info("review.start", { mode, repositoryPath, provider, model });
        const result = await orchestrate({
          mode,
          repositoryPath,
          runAiReview: !options.collectOnly,
          includeContext: Boolean(options.context ?? savedConfig.context),
          useEmbeddings: Boolean(options.embeddings ?? savedConfig.embeddings),
          ignorePaths: savedConfig.ignorePaths,
          provider,
          model,
          apiKey,
          apiBaseUrl,
          ollamaBaseUrl,
          maxContextTokens,
          timeoutMs,
          onProgress:
            format === "json"
              ? undefined
              : (message) => log(stripTerminalControlChars(maskSensitiveText(message)))
        });
        cliLogger.info("review.complete", {
          mode,
          findings: result.report?.findings.length ?? 0
        });

        if (result.report) {
          const rendered =
            format === "json"
              ? formatJsonReport(result.report)
              : formatTerminalReport(result.report);

          if (options.out) {
            const outPath = resolve(options.out);
            await writeOutputFile(outPath, rendered);
            if (format === "terminal") {
              log(rendered);
            }
            log(`Report written to ${outPath}`);
          } else {
            log(rendered);
          }
          return;
        }

        if (result.mode === "diff") {
          if (!result.hasChanges) {
            log("No Git changes found (staged, unstaged, or untracked).");
            return;
          }

          log(
            `Collected Git changes in ${result.repositoryPath}: ` +
              `staged=${result.changes.stagedDiff ? "yes" : "no"}, ` +
              `unstaged=${result.changes.unstagedDiff ? "yes" : "no"}, ` +
              `untracked=${result.changes.untrackedFiles.length} file(s).`
          );
          return;
        }

        log(
          `Scanned ${result.fileCount} eligible source file(s) in ${result.repositoryPath}.`
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        error(`Error: ${stripTerminalControlChars(maskSensitiveText(message))}`);
        setExitCode(1);
      }
    });

  program
    .command("test")
    .description("Analyze coverage gaps, generate unit tests, and optionally run in Docker")
    .option("-f, --file <path>", "Target a single source file")
    .option("--diff", "Generate tests for changed/untracked Git files")
    .option("--all", "Analyze or generate tests across repository source files")
    .option("--gaps-only", "Only report untested exported symbols (no AI or Docker calls)")
    .option("--limit <count>", "Max files to generate in --diff/--all mode (number or 'all'; default 5 for --all)")
    .option("-p, --path <directory>", "Target repository path", process.cwd())
    .option(
      "--provider <mode>",
      "AI provider: auto, ollama, or api (prompts interactively when omitted)"
    )
    .option("-m, --model <name>", "Override model name")
    .option("--api-key <key>", "API key for third-party API provider")
    .option("--api-base-url <url>", "Base URL for third-party API")
    .option("--num-ctx <tokens>", "Context window size in tokens")
    .option("--timeout <ms>", "Request timeout in milliseconds")
    .option("-o, --out <file>", "Output test file path (single --file mode only)")
    .option("--write", "Write generated test file(s) to disk")
    .option("--force", "Overwrite existing test files when used with --write")
    .option("--run", "Execute generated tests inside an isolated Docker container")
    .option("--mutate", "Run mutation evaluation inside Docker (requires --run)")
    .option("--coverage", "Collect Vitest coverage inside Docker (requires --run)")
    .option("--format <format>", "Output format: terminal or json", "terminal")
    .option("--choose-model", "Re-open the interactive model selector")
    .action(async (options: TestCommandOptions) => {
      try {
        const targetMode = resolveTestTargetMode(options);
        const format = resolveOutputFormat(options.format);
        const noLimit = options.limit?.trim().toLowerCase() === "all";
        const limit = noLimit
          ? undefined
          : parsePositiveIntOption(options.limit, "--limit");

        if ((options.mutate || options.coverage) && !options.run) {
          throw new Error(
            "--mutate and --coverage require --run (isolated Docker execution)."
          );
        }
        if (options.gapsOnly && (options.run || options.write || options.out)) {
          throw new Error(
            "--gaps-only only reports coverage gaps and cannot be combined with --run, --write, or --out."
          );
        }
        if (targetMode !== "file" && options.out) {
          throw new Error(
            "Cannot use --out with --diff or --all; use --write to save per-file tests."
          );
        }

        const rawBasePath = resolve(options.path ?? process.cwd());
        const basePath = await realpath(rawBasePath).catch(() => rawBasePath);
        let repoRoot = await discoverRepositoryRoot(basePath).catch(
          () => basePath
        );
        let existingTestFiles: Array<{ path: string; content: string }> = [];
        let targetFiles: Array<{ path: string; content: string }> = [];

        const projectConfigForScan = await loadProjectConfig(repoRoot);
        const scanOptions = projectConfigForScan.ignorePaths?.length
          ? { ignorePaths: projectConfigForScan.ignorePaths }
          : undefined;

        if (targetMode === "file") {
          const targetAbs = resolve(basePath, options.file!);
          if (deps.readSourceFile) {
            const rel = options.file!.replaceAll("\\", "/");
            targetFiles = [{ path: rel, content: await readSourceFile(targetAbs) }];
          } else {
            const targetStat = await stat(targetAbs).catch(() => null);
            if (targetStat?.isDirectory()) {
              throw new Error(
                `Target path is a directory, not a file: ${options.file}. Pass a source file path.`
              );
            }

            const targetRel = relative(repoRoot, targetAbs).replaceAll("\\", "/");
            const safeTarget = await readSafeSourceFile(repoRoot, targetRel);
            if (!safeTarget) {
              throw new Error(`Unable to safely read target file: ${options.file}`);
            }
            if (detectAstLanguage(safeTarget.path) === "unsupported") {
              throw new Error(
                `Test generation is only supported for TypeScript and JavaScript files (got "${options.file}").`
              );
            }
            targetFiles = [safeTarget];

            const scan = scanOptions
              ? await scanRepo(repoRoot, scanOptions)
              : await scanRepo(repoRoot);
            existingTestFiles = scan.files.filter((f) => isTestFilePath(f.path));
          }
        } else {
          const scan = scanOptions
            ? await scanRepo(repoRoot, scanOptions)
            : await scanRepo(repoRoot);
          repoRoot = scan.rootPath;
          existingTestFiles = scan.files.filter((f) => isTestFilePath(f.path));

          if (targetMode === "diff") {
            const changes = await collectChanges(repoRoot);
            const changedPaths = new Set([
              ...extractFilesFromDiff(changes.stagedDiff),
              ...extractFilesFromDiff(changes.unstagedDiff),
              ...changes.untrackedFiles.map((f) => f.path)
            ]);
            targetFiles = scan.files.filter(
              (f) =>
                changedPaths.has(f.path) &&
                !isTestFilePath(f.path) &&
                detectAstLanguage(f.path) !== "unsupported"
            );
          } else {
            targetFiles = scan.files.filter(
              (f) =>
                !isTestFilePath(f.path) &&
                detectAstLanguage(f.path) !== "unsupported"
            );
          }
        }

        const gapReports: CoverageGapAnalysis[] = analyzeRepositoryCoverageGaps(
          targetFiles,
          existingTestFiles
        );

        if (options.gapsOnly) {
          const filesWithGaps = gapReports.filter(
            (g) => g.untestedSymbols.length > 0
          );
          if (format === "json") {
            log(
              JSON.stringify(
                {
                  mode: targetMode,
                  repositoryPath: repoRoot,
                  totalFilesAnalyzed: gapReports.length,
                  filesWithGaps: filesWithGaps.length,
                  gaps: gapReports
                },
                null,
                2
              )
            );
            return;
          }

          log("========================================");
          log(`Carrot Coverage Gap Report (${targetMode.toUpperCase()})`);
          log("========================================");
          log(`Repository : ${repoRoot}`);
          log(`Analyzed   : ${gapReports.length} file(s)`);
          log(`With Gaps  : ${filesWithGaps.length} file(s)`);
          log("");
          if (filesWithGaps.length === 0) {
            log("All analyzed exported symbols are referenced in tests.");
            return;
          }
          for (const gap of filesWithGaps) {
            const names = gap.untestedSymbols.map((s) => s.name).join(", ");
            log(
              `- ${gap.targetFile} (${gap.untestedSymbols.length}/${gap.exportedSymbols.length} untested): ${names}`
            );
          }
          return;
        }

        let filesToGenerate: Array<{ path: string; content: string }>;
        if (targetMode === "file") {
          filesToGenerate = targetFiles;
        } else {
          const fileMap = new Map(targetFiles.map((f) => [f.path, f]));
          const candidates = gapReports
            .filter((g) => g.untestedSymbols.length > 0)
            .map((g) => fileMap.get(g.targetFile)!)
            .filter(Boolean);

          const effectiveLimit = noLimit
            ? candidates.length
            : limit ?? (targetMode === "all" ? 5 : candidates.length);
          filesToGenerate = candidates.slice(0, effectiveLimit);
        }

        if (filesToGenerate.length === 0) {
          const msg =
            targetFiles.length === 0
              ? `No eligible TypeScript/JavaScript source files found for --${targetMode}.`
              : `No untested exported symbols found across ${targetFiles.length} file(s).`;
          if (format === "json") {
            log(JSON.stringify({ mode: targetMode, reports: [], message: msg }, null, 2));
          } else {
            log(msg);
          }
          return;
        }

        let normalizedOutPath: string | undefined;
        if (options.out) {
          const outAbs = resolve(repoRoot, options.out);
          if (!isInsideDirectory(repoRoot, outAbs)) {
            throw new Error(
              `Output path "${options.out}" must be inside repository root "${repoRoot}".`
            );
          }
          normalizedOutPath = relative(repoRoot, outAbs).replaceAll("\\", "/");
        }

        const {
          provider,
          model,
          apiKey,
          apiBaseUrl,
          ollamaBaseUrl,
          maxContextTokens,
          timeoutMs
        } = await resolveCliProviderSettings({
          ...options,
          projectRoot: repoRoot
        });

        cliLogger.info("test.start", {
          targetMode,
          repoRoot,
          fileCount: filesToGenerate.length,
          provider,
          model
        });

        const resolvedProvider = await resolveProvider({
          provider,
          model,
          apiKey,
          apiBaseUrl,
          ollamaBaseUrl,
          numCtx: maxContextTokens,
          timeoutMs
        });

        let cancelled = false;
        const onSigInt = () => {
          cancelled = true;
          cliLogger.warn("test.cancelled", { completed: reports.length });
          setExitCode(130);
        };
        process.once("SIGINT", onSigInt);

        const existingTestPathSet = new Set(
          existingTestFiles.map((tf) => tf.path.replaceAll("\\", "/").replace(/^\.\//, ""))
        );
        const reports: AutonomousTestReport[] = [];
        const failures: Array<{ file: string; error: string }> = [];

        try {
          for (let idx = 0; idx < filesToGenerate.length; idx++) {
            if (cancelled) {
              break;
            }
          const tf = filesToGenerate[idx];
          if (format !== "json" && filesToGenerate.length > 1) {
            log(
              `\n[${idx + 1}/${filesToGenerate.length}] Generating tests for ${tf.path}...`
            );
          }

          try {
            const safeOutputPath =
              normalizedOutPath ??
              (options.write
                ? await resolveNonClobberingTestPath(
                    repoRoot,
                    tf.path,
                    existingTestPathSet,
                    options.force
                  )
                : undefined);

            const report = await runTestEngineer({
              repositoryPath: repoRoot,
              targetFile: tf,
              existingTestFiles,
              outputTestPath: safeOutputPath,
              provider: resolvedProvider,
              model,
              maxContextTokens,
              timeoutMs,
              runInDocker: Boolean(options.run),
              runMutations: Boolean(options.mutate),
              withCoverage: Boolean(options.coverage),
              onProgress:
                format === "json"
                  ? undefined
                  : (message) =>
                      log(stripTerminalControlChars(maskSensitiveText(message)))
            });

            if (options.write || options.out) {
              if (report.executed && !report.runResult?.passed) {
                if (format === "terminal") {
                  log(
                    `Skipped writing ${report.outputTestPath} because Docker tests did not pass.`
                  );
                }
              } else {
                const targetRelOut =
                  safeOutputPath ?? report.outputTestPath;
                const outAbs = resolve(repoRoot, targetRelOut);
                await writeOutputFile(outAbs, report.testCode);
                if (format === "terminal") {
                  log(`Test file written to ${outAbs}`);
                }
              }
            }

            reports.push(report);
          } catch (fileErr) {
            const msg =
              fileErr instanceof Error ? fileErr.message : String(fileErr);
            if (targetMode === "file") {
              throw fileErr;
            }
            failures.push({ file: tf.path, error: msg });
            if (format === "terminal") {
              error(
                `Error on ${stripTerminalControlChars(tf.path)}: ${stripTerminalControlChars(maskSensitiveText(msg))}`
              );
            }
          }
        }
        } finally {
          process.off("SIGINT", onSigInt);
        }

        if (format === "json") {
          log(
            JSON.stringify(
              targetMode === "file"
                ? reports[0]
                : { mode: targetMode, reports, failures },
              null,
              2
            )
          );
          if (failures.length > 0) {
            setExitCode(1);
          }
          return;
        }

        const cleanOut = (v: string, preserveNewlines = false) =>
          stripTerminalControlChars(maskSensitiveText(v), preserveNewlines);

        for (const report of reports) {
          log("========================================");
          log(`Carrot Autonomous Test Engineer v${getPackageVersion()}`);
          log("========================================");
          log(`Target     : ${cleanOut(report.targetFile)}`);
          log(`Test Path  : ${cleanOut(report.outputTestPath)}`);
          log(`Provider   : ${cleanOut(report.provider)} (${cleanOut(report.model)})`);
          log(
            `Untested   : ${report.gaps.untestedSymbols.length}/${report.gaps.exportedSymbols.length} exported symbol(s)`
          );
          if (report.executed && report.runResult) {
            log(
              `Docker Run : ${report.runResult.passed ? "PASSED" : "FAILED"} ` +
                `(${report.runResult.passedTests}/${report.runResult.totalTests}, attempts=${report.attempts})`
            );
            if (!report.runResult.passed && report.diagnosis) {
              log(`Diagnosis  : ${cleanOut(report.diagnosis.summary, true)}`);
            }
            if (report.mutationResult) {
              log(
                `Mutations  : ${report.mutationResult.killedMutants}/${report.mutationResult.totalMutants} killed ` +
                  `(${Math.round(report.mutationResult.mutationScore * 100)}%)`
              );
            }
          } else {
            log("Docker Run : skipped (pass --run to execute in Docker)");
          }
          if (!options.write && !options.out) {
            log("");
            log(cleanOut(report.testCode, true));
          }
        }

        if (failures.length > 0) {
          log("");
          log(`Failed files (${failures.length}):`);
          for (const f of failures) {
            log(`- ${cleanOut(f.file)}: ${cleanOut(f.error)}`);
          }
          setExitCode(1);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        error(`Error: ${stripTerminalControlChars(maskSensitiveText(message))}`);
        setExitCode(1);
      }
    });

  const configCmd = program
    .command("config")
    .description("Manage persistent Carrot settings (~/.carrot/config.json)");

  configCmd
    .command("set")
    .description("Save API key, base URL, provider, or model settings permanently")
    .option("--provider <mode>", "Default provider: auto, ollama, or api")
    .option("--api-key <key>", "Saved API key")
    .option("--api-base-url <url>", "Saved API base URL")
    .option("--api-model <model>", "Saved API model name (e.g. gemini-3.5-flash-lite)")
    .option("--ollama-model <model>", "Saved local Ollama model name")
    .option("--ollama-base-url <url>", "Saved local Ollama base URL")
    .option("--num-ctx <tokens>", "Default context window size in tokens")
    .action(async (options: ConfigSetCommandOptions) => {
      try {
        const updates: Partial<CarrotConfig> = {};
        if (options.provider !== undefined) {
          updates.defaultProvider = resolveProviderOption(options.provider);
        }
        if (options.apiKey !== undefined) {
          const trimmedKey = options.apiKey.trim();
          if (!trimmedKey || /[\r\n\0]/.test(trimmedKey)) {
            throw new Error("API key cannot be empty or contain control characters.");
          }
          updates.apiKey = trimmedKey;
          const detected = detectApiPresetFromKey(updates.apiKey);
          if (detected && options.apiBaseUrl === undefined) {
            updates.apiBaseUrl = detected.baseUrl;
          }
        }
        if (options.apiBaseUrl !== undefined) {
          updates.apiBaseUrl = validateHttpBaseUrl(options.apiBaseUrl, "API");
        }
        if (options.apiModel !== undefined) {
          updates.apiModel = options.apiModel.trim();
        }
        if (options.ollamaModel !== undefined) {
          updates.ollamaModel = options.ollamaModel.trim();
        }
        if (options.ollamaBaseUrl !== undefined) {
          updates.ollamaBaseUrl = validateHttpBaseUrl(options.ollamaBaseUrl, "Ollama");
        }
        if (options.numCtx !== undefined) {
          updates.numCtx = parsePositiveIntOption(options.numCtx, "--num-ctx");
        }

        if (Object.keys(updates).length === 0) {
          throw new Error(
            "Provide at least one setting (e.g. --api-key, --api-base-url, --api-model, --provider)."
          );
        }

        await saveConfig(updates);
        log(`Configuration saved to ${configPath}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        error(`Error: ${stripTerminalControlChars(maskSensitiveText(message))}`);
        setExitCode(1);
      }
    });

  configCmd
    .command("show")
    .description("Show saved Carrot configuration (API key masked)")
    .action(async () => {
      try {
        const current = await loadConfig();
        log(`Config file: ${configPath}`);
        log(
          JSON.stringify(
            {
              ...current,
              apiKey: maskApiKey(current.apiKey)
            },
            null,
            2
          )
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        error(`Error: ${stripTerminalControlChars(maskSensitiveText(message))}`);
        setExitCode(1);
      }
    });

  configCmd
    .command("reset")
    .description("Remove saved Carrot configuration")
    .action(async () => {
      try {
        await clearConfig();
        log(`Cleared configuration at ${configPath}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        error(`Error: ${stripTerminalControlChars(maskSensitiveText(message))}`);
        setExitCode(1);
      }
    });

  return program;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }

  try {
    return pathToFileURL(realpathSync.native(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  await createCliProgram().parseAsync(process.argv);
}
