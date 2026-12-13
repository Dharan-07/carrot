#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import {
  orchestrateReview,
  type ReviewMode
} from "../core/review-orchestrator.js";

export interface ReviewCommandOptions {
  diff?: boolean;
  all?: boolean;
  path?: string;
}

export interface CliDependencies {
  orchestrate?: typeof orchestrateReview;
  log?: (message: string) => void;
  error?: (message: string) => void;
  setExitCode?: (code: number) => void;
}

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

/**
 * Builds the Commander CLI program with injectable dependencies for testing.
 */
export function createCliProgram(deps: CliDependencies = {}): Command {
  const orchestrate = deps.orchestrate ?? orchestrateReview;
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
    .action(async (options: ReviewCommandOptions) => {
      try {
        const mode = resolveReviewMode(options);
        const repositoryPath = resolve(options.path ?? process.cwd());

        const result = await orchestrate({
          mode,
          repositoryPath,
          onProgress: (message) => log(message)
        });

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
