import type { CodeReviewReport } from "../ai/review-engine.js";
import { maskSensitiveText } from "../utils/logger.js";
import type { FindingSeverity } from "../validation/finding-schema.js";

export interface JsonReportPayload extends CodeReviewReport {
  summary: {
    totalFindings: number;
    bySeverity: Record<FindingSeverity, number>;
  };
}

/**
 * Formats a `CodeReviewReport` as structured JSON with severity summary counts
 * and masked secret tokens.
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

  const sanitizedFindings = report.findings.map((f) => ({
    ...f,
    title: maskSensitiveText(f.title),
    evidence: maskSensitiveText(f.evidence),
    description: maskSensitiveText(f.description),
    suggestion: maskSensitiveText(f.suggestion)
  }));

  const payload: JsonReportPayload = {
    ...report,
    repositoryPath: maskSensitiveText(report.repositoryPath),
    provider: maskSensitiveText(report.provider),
    model: maskSensitiveText(report.model),
    findings: sanitizedFindings,
    warnings: report.warnings.map((w) => maskSensitiveText(w)),
    summary: {
      totalFindings: sanitizedFindings.length,
      bySeverity
    }
  };

  return pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
}
