#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import type { ProviderMode } from "../ai/provider-factory.js";
import {
  clearCarrotConfig,
  getDefaultConfigPath,
  loadCarrotConfig,
  maskApiKey,
  saveCarrotConfig,
  type CarrotConfig
} from "../config/carrot-config.js";
import {
  orchestrateReview,
  type ReviewMode
} from "../core/review-orchestrator.js";
import { formatJsonReport } from "../output/json-reporter.js";
import { formatTerminalReport } from "../output/terminal-reporter.js";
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
  writeOutputFile?: (path: string, content: string) => Promise<void>;
  promptProvider?: (input: PromptSelectionInput) => Promise<PromptSelectionResult>;
  loadConfig?: () => Promise<CarrotConfig>;
  saveConfig?: (updates: Partial<CarrotConfig>) => Promise<CarrotConfig>;
  clearConfig?: () => Promise<void>;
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
  if (parsed <= 0) {
    throw new Error(`${flagName} must be a positive integer, got "${raw}".`);
  }
  return parsed;
}

/**
 * Builds the Commander CLI program with injectable dependencies for testing.
 */
export function createCliProgram(deps: CliDependencies = {}): Command {
  const env = deps.env ?? process.env;
  const configPath = getDefaultConfigPath(env);

  const orchestrate = deps.orchestrate ?? orchestrateReview;
  const writeOutputFile =
    deps.writeOutputFile ??
    (async (filePath: string, content: string) => {
      await writeFile(filePath, content, "utf8");
    });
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

  const program = new Command();

  program
    .name("carrot")
    .description("Local AI Code Reviewer & Autonomous Test Engineer")
    .version("1.0.0");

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
        const savedConfig = await loadConfig();
        const maxContextTokens =
          parsePositiveIntOption(options.numCtx, "--num-ctx") ??
          savedConfig.numCtx;
        const timeoutMs = parsePositiveIntOption(options.timeout, "--timeout");
        const repositoryPath = resolve(options.path ?? process.cwd());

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
          model = model ?? savedConfig.ollamaModel ?? savedConfig.apiModel;
        }

        const result = await orchestrate({
          mode,
          repositoryPath,
          runAiReview: !options.collectOnly,
          includeContext: Boolean(options.context),
          useEmbeddings: Boolean(options.embeddings),
          provider,
          model,
          apiKey,
          apiBaseUrl,
          maxContextTokens,
          timeoutMs,
          onProgress:
            format === "json" ? undefined : (message) => log(message)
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
        error(`Error: ${message}`);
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
          updates.apiKey = options.apiKey.trim();
          const detected = detectApiPresetFromKey(updates.apiKey);
          if (detected) {
            if (options.apiBaseUrl === undefined) {
              updates.apiBaseUrl = detected.baseUrl;
            }
            if (options.apiModel === undefined) {
              updates.apiModel = detected.defaultModel;
            }
          }
        }
        if (options.apiBaseUrl !== undefined) {
          updates.apiBaseUrl = options.apiBaseUrl.trim();
        }
        if (options.apiModel !== undefined) {
          updates.apiModel = options.apiModel.trim();
        }
        if (options.ollamaModel !== undefined) {
          updates.ollamaModel = options.ollamaModel.trim();
        }
        if (options.ollamaBaseUrl !== undefined) {
          updates.ollamaBaseUrl = options.ollamaBaseUrl.trim();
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
        error(`Error: ${message}`);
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
        error(`Error: ${message}`);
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
        error(`Error: ${message}`);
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
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  await createCliProgram().parseAsync(process.argv);
}
