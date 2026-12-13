import type { CollectedGitChanges } from "../../git/change-collector.js";
import type { SourceFile } from "../../utils/safe-file-reader.js";
import {
  estimateTokenCount,
  fitTextToContext,
  type LLMMessage
} from "../llm-provider.js";

export interface ReviewBatch {
  userPrompt: string;
  validFiles: string[];
  truncated: boolean;
}

export const REVIEW_SYSTEM_PROMPT = `You are Carrot, a senior software security and code-quality reviewer.
Analyze the provided code or Git diff for real, concrete issues across these categories:
- bug (logic errors, null/undefined dereferences, race conditions, off-by-one, broken edge cases)
- security (injection, path traversal, missing auth/validation, hardcoded secrets, unsafe deserialization)
- performance (N+1 queries, unnecessary O(n^2) loops, blocking I/O in hot paths, memory leaks)
- error-handling (swallowed exceptions, missing await/try-catch, unhandled rejections)
- maintainability (dead code, severe duplication, misleading contracts)

Rules:
1. Only report issues directly supported by the provided code or diff. Do NOT invent files, symbols, or line numbers.
2. Every finding MUST include an "evidence" field quoting the exact line or expression from the code.
3. Return ONLY valid JSON matching this exact structure (no markdown prose):
{
  "findings": [
    {
      "severity": "critical" | "high" | "medium" | "low" | "info",
      "category": "bug" | "security" | "performance" | "error-handling" | "maintainability",
      "file": "relative/path/to/file.ts",
      "line": 42,
      "title": "Short descriptive title",
      "evidence": "exact code snippet from that line",
      "description": "Clear explanation of the problem and impact",
      "suggestion": "Concrete fix"
    }
  ]
}
4. If no issues are found, return {"findings": []}.`;

export function addLineNumbers(content: string): string {
  return content
    .split(/\r?\n/)
    .map((line, idx) => `${idx + 1}: ${line}`)
    .join("\n");
}

/**
 * Extracts normalized relative file paths from unified Git diff headers.
 */
export function extractFilesFromDiff(diffText: string): string[] {
  const files = new Set<string>();
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      const path = line.slice("+++ b/".length).trim();
      if (path && path !== "/dev/null") {
        files.add(path);
      }
    } else if (line.startsWith("diff --git a/")) {
      const match = line.match(/^diff --git a\/.+ b\/(.+)$/);
      if (match?.[1]) {
        files.add(match[1].trim());
      }
    }
  }
  return Array.from(files);
}

function formatSourceFileSection(file: SourceFile): string {
  return `=== FILE: ${file.path} ===\n${addLineNumbers(file.content)}\n`;
}

/**
 * Splits a list of source files into context-budget-safe review batches.
 */
export function buildFileReviewBatches(
  files: SourceFile[],
  maxContextTokens = 8192,
  reserveTokens = 2048
): ReviewBatch[] {
  if (files.length === 0) {
    return [];
  }

  const budgetTokens = Math.max(512, maxContextTokens - reserveTokens);
  const batches: ReviewBatch[] = [];
  let currentSections: string[] = [];
  let currentFiles: string[] = [];
  let currentTokens = 0;

  const flushBatch = (truncated = false): void => {
    if (currentSections.length === 0) {
      return;
    }
    batches.push({
      userPrompt:
        "Review the following repository source files (with 1-based line numbers):\n\n" +
        currentSections.join("\n"),
      validFiles: currentFiles,
      truncated
    });
    currentSections = [];
    currentFiles = [];
    currentTokens = 0;
  };

  for (const file of files) {
    const section = formatSourceFileSection(file);
    const sectionTokens = estimateTokenCount(section);

    if (sectionTokens > budgetTokens) {
      flushBatch(false);
      const fitted = fitTextToContext(section, maxContextTokens, reserveTokens);
      batches.push({
        userPrompt:
          "Review the following repository source file (with 1-based line numbers):\n\n" +
          fitted.text,
        validFiles: [file.path],
        truncated: fitted.truncated
      });
      continue;
    }

    if (currentTokens + sectionTokens > budgetTokens && currentSections.length > 0) {
      flushBatch(false);
    }

    currentSections.push(section);
    currentFiles.push(file.path);
    currentTokens += sectionTokens;
  }

  flushBatch(false);
  return batches;
}

/**
 * Builds one or more context-safe review batches from collected Git changes.
 */
export function buildDiffReviewBatches(
  changes: CollectedGitChanges,
  maxContextTokens = 8192,
  reserveTokens = 2048
): ReviewBatch[] {
  const sections: string[] = [];
  const validFiles = new Set<string>();

  if (changes.stagedDiff.trim()) {
    sections.push(`=== STAGED GIT DIFF ===\n${changes.stagedDiff.trim()}\n`);
    for (const f of extractFilesFromDiff(changes.stagedDiff)) {
      validFiles.add(f);
    }
  }

  if (changes.unstagedDiff.trim()) {
    sections.push(`=== UNSTAGED GIT DIFF ===\n${changes.unstagedDiff.trim()}\n`);
    for (const f of extractFilesFromDiff(changes.unstagedDiff)) {
      validFiles.add(f);
    }
  }

  for (const file of changes.untrackedFiles) {
    validFiles.add(file.path);
  }

  if (sections.length === 0 && changes.untrackedFiles.length === 0) {
    return [];
  }

  const combinedDiff = sections.join("\n");
  const untrackedSections = changes.untrackedFiles.map(formatSourceFileSection);
  const fullDiffPrompt =
    "Review the following Git changes and untracked files:\n\n" +
    [combinedDiff, ...untrackedSections].filter(Boolean).join("\n");

  const budgetTokens = Math.max(512, maxContextTokens - reserveTokens);
  if (estimateTokenCount(fullDiffPrompt) <= budgetTokens) {
    return [
      {
        userPrompt: fullDiffPrompt,
        validFiles: Array.from(validFiles),
        truncated: false
      }
    ];
  }

  const batches: ReviewBatch[] = [];
  if (combinedDiff) {
    const fittedDiff = fitTextToContext(
      `Review the following Git diffs:\n\n${combinedDiff}`,
      maxContextTokens,
      reserveTokens
    );
    batches.push({
      userPrompt: fittedDiff.text,
      validFiles: Array.from(validFiles),
      truncated: fittedDiff.truncated
    });
  }

  if (changes.untrackedFiles.length > 0) {
    batches.push(
      ...buildFileReviewBatches(
        changes.untrackedFiles,
        maxContextTokens,
        reserveTokens
      )
    );
  }

  return batches;
}

export function buildReviewMessages(batch: ReviewBatch): LLMMessage[] {
  return [
    { role: "system", content: REVIEW_SYSTEM_PROMPT },
    { role: "user", content: batch.userPrompt }
  ];
}
