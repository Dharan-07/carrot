import type { CodeReviewReport } from "../ai/review-engine.js";
import type { FindingSeverity } from "../validation/finding-schema.js";

export interface JsonReportPayload extends CodeReviewReport {
  summary: {
    totalFindings: number;
    bySeverity: Record<FindingSeverity, number>;
  };
}

/**
 * Formats a `CodeReviewReport` as structured JSON with severity summary counts.
 */
export function formatJsonReport(
  report: CodeReviewReport,
  pretty = true
): string {
  const bySeverity: Record<FindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0
  };

  for (const finding of report.findings) {
    bySeverity[finding.severity]++;
  }

  const payload: JsonReportPayload = {
    ...report,
    summary: {
      totalFindings: report.findings.length,
      bySeverity
    }
  };

  return pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
}
