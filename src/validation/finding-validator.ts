import {
  ReviewFindingSchema,
  SEVERITY_ORDER,
  type FindingCategory,
  type FindingSeverity,
  type ReviewFinding
} from "./finding-schema.js";

export class FindingValidationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "FindingValidationError";
  }
}

export interface ValidatedFindingsResult {
  findings: ReviewFinding[];
  droppedCount: number;
  warnings: string[];
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4
};

const SEVERITY_ALIASES: Record<string, FindingSeverity> = {
  critical: "critical",
  blocker: "critical",
  severe: "critical",
  high: "high",
  error: "high",
  major: "high",
  medium: "medium",
  moderate: "medium",
  warning: "medium",
  warn: "medium",
  low: "low",
  minor: "low",
  info: "info",
  note: "info",
  suggestion: "info"
};

const CATEGORY_ALIASES: Record<string, FindingCategory> = {
  bug: "bug",
  bugs: "bug",
  logic: "bug",
  correctness: "bug",
  security: "security",
  vulnerability: "security",
  performance: "performance",
  perf: "performance",
  "error-handling": "error-handling",
  error_handling: "error-handling",
  "error handling": "error-handling",
  maintainability: "maintainability",
  quality: "maintainability"
};

/**
 * Extracts a JSON object or array from raw LLM text (handling markdown code fences or prose wrappers).
 */
export function extractJsonPayload(rawOutput: string): unknown {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    throw new FindingValidationError("Model returned an empty response");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fence / brace extraction.
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Fall through to brace extraction.
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      // Fall through to array extraction.
    }
  }

  const firstBracket = trimmed.indexOf("[");
  const lastBracket = trimmed.lastIndexOf("]");
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      return JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
    } catch (error) {
      throw new FindingValidationError("Failed to parse JSON from model output", {
        cause: error
      });
    }
  }

  throw new FindingValidationError("Model output did not contain valid JSON");
}

function normalizeRawFinding(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }

  const record = { ...(raw as Record<string, unknown>) };

  if (record.file === undefined) {
    record.file = record.path ?? record.filename;
  }
  if (record.evidence === undefined) {
    record.evidence = record.code ?? record.snippet;
  }
  if (record.description === undefined) {
    record.description =
      record.explanation ?? record.message ?? record.issue ?? record.detail;
  }
  if (record.suggestion === undefined) {
    record.suggestion =
      record.fix ?? record.recommendation ?? record.remediation ?? record.solution;
  }

  if (typeof record.severity === "string") {
    const normalized = record.severity.trim().toLowerCase();
    if (SEVERITY_ALIASES[normalized]) {
      record.severity = SEVERITY_ALIASES[normalized];
    } else if ((SEVERITY_ORDER as readonly string[]).includes(normalized)) {
      record.severity = normalized;
    }
  }

  if (typeof record.category === "string") {
    const normalized = record.category.trim().toLowerCase();
    if (CATEGORY_ALIASES[normalized]) {
      record.category = CATEGORY_ALIASES[normalized];
    }
  }

  if (typeof record.file === "string") {
    record.file = record.file.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  }

  if (typeof record.line === "string") {
    const lineMatch = record.line.trim().match(/^L?(\d+)(?:\s*-\s*\d+)?$/i);
    if (lineMatch?.[1]) {
      record.line = Number.parseInt(lineMatch[1], 10);
    }
  }

  return record;
}

function normalizeValidFiles(validFiles?: Iterable<string>): Set<string> | null {
  if (!validFiles) {
    return null;
  }

  const normalized = new Set<string>();
  for (const file of validFiles) {
    normalized.add(file.trim().replaceAll("\\", "/").replace(/^\.\//, ""));
  }
  return normalized.size > 0 ? normalized : null;
}

/**
 * Validates model output against `ReviewFindingSchema`, filters out findings for
 * non-existent files, deduplicates overlapping items, and sorts by severity.
 */
export function validateAndFilterFindings(
  rawOutput: string,
  validFiles?: Iterable<string>
): ValidatedFindingsResult {
  const payload = extractJsonPayload(rawOutput);

  let rawItems: unknown[];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.findings)) {
      rawItems = obj.findings;
    } else if (Object.keys(obj).length === 0) {
      // Small local models with JSON mode frequently emit `{}` when no issues exist.
      rawItems = [];
    } else if (
      (obj.severity !== undefined || obj.title !== undefined) &&
      (obj.file !== undefined || obj.path !== undefined)
    ) {
      rawItems = [obj];
    } else {
      throw new FindingValidationError(
        'Model JSON must be an object with a "findings" array'
      );
    }
  } else {
    throw new FindingValidationError(
      'Model JSON must be an object with a "findings" array'
    );
  }

  const allowedFiles = normalizeValidFiles(validFiles);
  const warnings: string[] = [];
  let droppedCount = 0;

  const deduped = new Map<string, ReviewFinding>();

  for (const item of rawItems) {
    const parsed = ReviewFindingSchema.safeParse(normalizeRawFinding(item));
    if (!parsed.success) {
      droppedCount++;
      warnings.push(
        `Dropped invalid finding: ${parsed.error.issues.map((i) => i.message).join("; ")}`
      );
      continue;
    }

    const finding = parsed.data;

    if (allowedFiles && !allowedFiles.has(finding.file)) {
      droppedCount++;
      warnings.push(
        `Dropped finding for unreviewed or hallucinated file: ${finding.file}`
      );
      continue;
    }

    const dedupeKey = `${finding.file.toLowerCase()}:${finding.line}:${finding.category}`;
    const existing = deduped.get(dedupeKey);
    if (!existing) {
      deduped.set(dedupeKey, finding);
      continue;
    }

    droppedCount++;
    if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[existing.severity]) {
      deduped.set(dedupeKey, finding);
    }
  }

  const findings = Array.from(deduped.values()).sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const fileDiff = a.file.localeCompare(b.file);
    if (fileDiff !== 0) {
      return fileDiff;
    }
    return a.line - b.line;
  });

  return {
    findings,
    droppedCount,
    warnings
  };
}
