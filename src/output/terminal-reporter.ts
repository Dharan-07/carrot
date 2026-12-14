import type { CodeReviewReport } from "../ai/review-engine.js";
import { stripTerminalControlChars } from "../utils/logger.js";
import { SEVERITY_ORDER, type FindingSeverity } from "../validation/finding-schema.js";

function countBySeverity(report: CodeReviewReport): Record<FindingSeverity, number> {
  const counts: Record<FindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0
  };

  for (const finding of report.findings) {
    counts[finding.severity]++;
  }

  return counts;
}

/**
 * Formats a `CodeReviewReport` as human-readable terminal text.
 */
export function formatTerminalReport(report: CodeReviewReport): string {
  const lines: string[] = [];

  lines.push("========================================");
  lines.push(`Carrot Code Review (${report.mode.toUpperCase()})`);
  lines.push("========================================");
  lines.push(`Repository : ${stripTerminalControlChars(report.repositoryPath)}`);
  lines.push(
    `Provider   : ${stripTerminalControlChars(report.provider)} (${stripTerminalControlChars(report.model)})`
  );
  lines.push(`Files      : ${report.reviewedFiles.length}`);
  lines.push(`Findings   : ${report.findings.length}`);
  lines.push(`Duration   : ${(report.durationMs / 1000).toFixed(2)}s`);

  const counts = countBySeverity(report);
  const summaryParts = SEVERITY_ORDER.filter((sev) => counts[sev] > 0).map(
    (sev) => `${sev}=${counts[sev]}`
  );
  if (summaryParts.length > 0) {
    lines.push(`Breakdown  : ${summaryParts.join(", ")}`);
  }

  lines.push("");

  if (report.findings.length === 0) {
    lines.push("No issues found.");
  } else {
    for (let i = 0; i < report.findings.length; i++) {
      const f = report.findings[i];
      lines.push(
        `${i + 1}. [${f.severity.toUpperCase()}] (${f.category}) ${stripTerminalControlChars(f.file)}:${f.line} - ${stripTerminalControlChars(f.title)}`
      );
      lines.push(`   Evidence   : ${stripTerminalControlChars(f.evidence, true)}`);
      lines.push(`   Issue      : ${stripTerminalControlChars(f.description, true)}`);
      lines.push(`   Suggestion : ${stripTerminalControlChars(f.suggestion, true)}`);
      if (i < report.findings.length - 1) {
        lines.push("");
      }
    }
  }

  if (report.warnings.length > 0) {
    lines.push("");
    lines.push(`Warnings (${report.warnings.length}):`);
    for (const warning of report.warnings) {
      lines.push(`- ${stripTerminalControlChars(warning)}`);
    }
  }

  return lines.join("\n");
}
