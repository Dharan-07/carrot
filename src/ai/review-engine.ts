import type { CollectedGitChanges } from "../git/change-collector.js";
import type { RepositoryScanResult } from "../repository/repository-scanner.js";
import { stripTerminalControlChars } from "../utils/logger.js";
import {
  SEVERITY_ORDER,
  type FindingSeverity,
  type ReviewFinding
} from "../validation/finding-schema.js";
import {
  FindingValidationError,
  validateAndFilterFindings
} from "../validation/finding-validator.js";
import type { LLMMessage, LLMProvider } from "./llm-provider.js";
import {
  buildDiffReviewBatches,
  buildFileReviewBatches,
  buildReviewMessages,
  type ReviewBatch
} from "./prompts/review-prompt.js";

export type ReviewEngineInput =
  | {
      mode: "diff";
      repositoryPath: string;
      changes: CollectedGitChanges;
    }
  | {
      mode: "all";
      repositoryPath: string;
      scan: RepositoryScanResult;
    };

export interface ReviewEngineOptions {
  provider: LLMProvider;
  model?: string;
  maxContextTokens?: number;
  maxRetries?: number;
  temperature?: number;
  timeoutMs?: number;
  contextPrompt?: string;
  ignorePaths?: string[];
  onProgress?: (message: string) => void;
}

export interface CodeReviewReport {
  provider: string;
  model: string;
  mode: "diff" | "all";
  repositoryPath: string;
  reviewedFiles: string[];
  findings: ReviewFinding[];
  warnings: string[];
  batchesProcessed: number;
  durationMs: number;
}

const SEVERITY_RANK: Record<FindingSeverity, number> = Object.fromEntries(
  SEVERITY_ORDER.map((sev, index) => [sev, index])
) as Record<FindingSeverity, number>;

function mergeFindings(batchesFindings: ReviewFinding[][]): ReviewFinding[] {
  const deduped = new Map<string, ReviewFinding>();

  for (const list of batchesFindings) {
    for (const finding of list) {
      const key = `${finding.file.toLowerCase()}:${finding.line}:${finding.category}`;
      const existing = deduped.get(key);
      if (!existing || SEVERITY_RANK[finding.severity] < SEVERITY_RANK[existing.severity]) {
        deduped.set(key, finding);
      }
    }
  }

  return Array.from(deduped.values()).sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const fileDiff = a.file.localeCompare(b.file);
    return fileDiff !== 0 ? fileDiff : a.line - b.line;
  });
}

async function reviewSingleBatch(
  batch: ReviewBatch,
  model: string,
  options: ReviewEngineOptions
): Promise<{ findings: ReviewFinding[]; warnings: string[] }> {
  const maxRetries = options.maxRetries ?? 1;
  const messages: LLMMessage[] = buildReviewMessages(batch, options.contextPrompt);
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const response = await options.provider.complete({
      model,
      messages,
      format: "json",
      temperature: options.temperature ?? 0.1,
      maxContextTokens: options.maxContextTokens,
      timeoutMs: options.timeoutMs
    });

    try {
      const validated = validateAndFilterFindings(
        response.content,
        batch.validFiles
      );

      // If the model emitted findings but all were malformed, trigger a repair retry.
      if (
        validated.findings.length === 0 &&
        validated.droppedCount > 0 &&
        attempt < maxRetries
      ) {
        messages.push(
          { role: "assistant", content: response.content },
          {
            role: "user",
            content:
              `All ${validated.droppedCount} finding(s) in your response were rejected (${validated.warnings.join("; ")}). ` +
              'Return ONLY valid JSON {"findings": [{ "severity", "category", "file", "line", "title", "evidence", "description", "suggestion" }]} using objects with all 8 required fields.'
          }
        );
        continue;
      }

      return {
        findings: validated.findings,
        warnings: validated.warnings
      };
    } catch (error) {
      if (!(error instanceof FindingValidationError) || attempt === maxRetries) {
        lastError = error;
        break;
      }

      messages.push(
        { role: "assistant", content: response.content },
        {
          role: "user",
          content:
            `Your previous response was invalid (${error.message}). ` +
            'Reply ONLY with valid JSON matching {"findings": [...]} and include all required fields.'
        }
      );
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new FindingValidationError("Failed to obtain valid review findings from model");
}

export const DEFAULT_MAX_BATCH_INPUT_TOKENS = 2500;
const PROMPT_RESERVE_TOKENS = 2048;

/**
 * Runs AI code review over collected Git changes or scanned repository files,
 * validating and deduplicating all findings.
 */
export async function runCodeReview(
  input: ReviewEngineInput,
  options: ReviewEngineOptions
): Promise<CodeReviewReport> {
  const startTime = Date.now();
  const maxContextTokens = options.maxContextTokens ?? 8192;
  const batchContextTokens = Math.min(
    maxContextTokens,
    DEFAULT_MAX_BATCH_INPUT_TOKENS + PROMPT_RESERVE_TOKENS
  );

  const batches =
    input.mode === "diff"
      ? buildDiffReviewBatches(
          input.changes,
          batchContextTokens,
          PROMPT_RESERVE_TOKENS,
          options.ignorePaths
        )
      : buildFileReviewBatches(input.scan.files, batchContextTokens, PROMPT_RESERVE_TOKENS);

  const reviewedFiles = Array.from(
    new Set(batches.flatMap((batch) => batch.validFiles))
  ).sort();

  const model = await options.provider.selectModel(options.model);

  if (batches.length === 0) {
    return {
      provider: options.provider.name,
      model,
      mode: input.mode,
      repositoryPath: input.repositoryPath,
      reviewedFiles: [],
      findings: [],
      warnings: [],
      batchesProcessed: 0,
      durationMs: Date.now() - startTime
    };
  }

  const allFindings: ReviewFinding[][] = [];
  const warnings: string[] = [];

  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index];
    if (batch.truncated) {
      warnings.push(
        `Batch ${index + 1} (${batch.validFiles.join(", ")}) was truncated to fit the context window.`
      );
    }

    options.onProgress?.(
      `Reviewing batch ${index + 1}/${batches.length} with ${stripTerminalControlChars(options.provider.name)} (${stripTerminalControlChars(model)})...`
    );

    try {
      const result = await reviewSingleBatch(batch, model, options);
      allFindings.push(result.findings);
      warnings.push(...result.warnings);
    } catch (err) {
      if (batches.length > 1 && err instanceof FindingValidationError) {
        warnings.push(
          `Batch ${index + 1}/${batches.length} (${batch.validFiles.join(", ")}) skipped: ${err.message}`
        );
        continue;
      }
      throw err;
    }
  }

  return {
    provider: options.provider.name,
    model,
    mode: input.mode,
    repositoryPath: input.repositoryPath,
    reviewedFiles,
    findings: mergeFindings(allFindings),
    warnings,
    batchesProcessed: batches.length,
    durationMs: Date.now() - startTime
  };
}
