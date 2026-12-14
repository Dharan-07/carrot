import type { LLMProvider } from "../ai/llm-provider.js";
import type { SourceFile } from "../utils/safe-file-reader.js";
import { extractJsonPayload } from "../validation/finding-validator.js";
import {
  generateTestsForFile,
  regenerateImprovedTest,
  type CoverageGapAnalysis
} from "./test-generator.js";
import {
  runTestsInDocker,
  type DockerTestRunOptions,
  type DockerTestRunOutput
} from "./test-runner.js";

export interface TestFailureDetail {
  testName: string;
  errorMessage: string;
}

export interface ParsedTestResults {
  passed: boolean;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  failures: TestFailureDetail[];
  coveragePercent?: number;
}

export type FailureKind =
  | "timeout"
  | "import-error"
  | "syntax-error"
  | "assertion-failure"
  | "runtime-error";

export interface FailureDiagnosis {
  kind: FailureKind;
  summary: string;
}

export interface CodeMutant {
  id: string;
  description: string;
  line: number;
  mutatedCode: string;
}

export interface MutationEvaluationResult {
  totalMutants: number;
  killedMutants: number;
  survivedMutants: number;
  mutationScore: number;
  details: Array<{
    id: string;
    description: string;
    line: number;
    killed: boolean;
  }>;
}

export interface AutonomousTestOptions {
  repositoryPath: string;
  targetFile: SourceFile;
  existingTestFiles?: SourceFile[];
  outputTestPath?: string;
  provider: LLMProvider;
  model?: string;
  maxContextTokens?: number;
  timeoutMs?: number;
  runInDocker?: boolean;
  runMutations?: boolean;
  maxMutants?: number;
  maxRepairAttempts?: number;
  withCoverage?: boolean;
  onProgress?: (message: string) => void;
  dockerExecFn?: DockerTestRunOptions["execFn"];
}

export interface AutonomousTestReport {
  targetFile: string;
  outputTestPath: string;
  testCode: string;
  coveredSymbols: string[];
  gaps: CoverageGapAnalysis;
  executed: boolean;
  attempts: number;
  runResult?: ParsedTestResults;
  diagnosis?: FailureDiagnosis;
  mutationResult?: MutationEvaluationResult;
  provider: string;
  model: string;
  durationMs: number;
}

interface RawVitestJsonReport {
  success?: boolean;
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  testResults?: Array<{
    name?: string;
    message?: string;
    assertionResults?: Array<{
      fullName?: string;
      title?: string;
      status?: string;
      failureMessages?: string[];
    }>;
  }>;
}

function extractVitestJsonReport(stdout: string): RawVitestJsonReport | null {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as RawVitestJsonReport;
      if (
        parsed &&
        typeof parsed === "object" &&
        (typeof parsed.numTotalTests === "number" ||
          Array.isArray(parsed.testResults))
      ) {
        return parsed;
      }
    } catch {
      // Continue scanning lines
    }
  }

  try {
    const raw = extractJsonPayload(stdout) as RawVitestJsonReport;
    if (
      raw &&
      typeof raw === "object" &&
      (typeof raw.numTotalTests === "number" || Array.isArray(raw.testResults))
    ) {
      return raw;
    }
  } catch {
    // Ignore
  }

  return null;
}

/**
 * Parses Vitest `--reporter=json` output (with text fallback when Vitest crashes before JSON).
 */
export function parseVitestOutput(
  output: DockerTestRunOutput
): ParsedTestResults {
  const combined = `${output.stdout}\n${output.stderr}`;
  const coverageMatch = combined.match(/All files\s*\|\s*(\d+(?:\.\d+)?)/);
  const coveragePercent = coverageMatch?.[1]
    ? Number.parseFloat(coverageMatch[1])
    : undefined;

  const raw = extractVitestJsonReport(output.stdout);
  if (raw) {
    const failures: TestFailureDetail[] = [];

    for (const suite of raw.testResults ?? []) {
      if (suite.message && (suite.assertionResults?.length ?? 0) === 0) {
        failures.push({
          testName: suite.name ?? "Test suite load error",
          errorMessage: suite.message
        });
      }

      for (const assertion of suite.assertionResults ?? []) {
        if (assertion.status === "failed") {
          failures.push({
            testName: assertion.fullName ?? assertion.title ?? "Unnamed test",
            errorMessage:
              (assertion.failureMessages ?? []).join("\n") ||
              "Assertion failed"
          });
        }
      }
    }

    const totalTests = raw.numTotalTests ?? 0;
    const passedTests = raw.numPassedTests ?? 0;
    const failedTests = raw.numFailedTests ?? failures.length;

    return {
      passed: output.exitCode === 0 && failedTests === 0 && (raw.success ?? true),
      totalTests,
      passedTests,
      failedTests,
      failures,
      coveragePercent
    };
  }

  const passed = output.exitCode === 0 && !output.timedOut;
  return {
    passed,
    totalTests: 0,
    passedTests: 0,
    failedTests: passed ? 0 : 1,
    failures: passed
      ? []
      : [
          {
            testName: "Vitest execution",
            errorMessage:
              (output.stderr || output.stdout).trim().slice(0, 1500) ||
              `Exited with code ${output.exitCode}`
          }
        ],
    coveragePercent
  };
}

/**
 * Classifies and summarizes why a Docker test execution failed.
 */
export function diagnoseTestFailure(
  parsed: ParsedTestResults,
  output: DockerTestRunOutput
): FailureDiagnosis {
  if (output.timedOut) {
    return {
      kind: "timeout",
      summary: `Test execution timed out after ${output.durationMs}ms.`
    };
  }

  const text = [
    ...parsed.failures.map((f) => `${f.testName}: ${f.errorMessage}`),
    output.stderr
  ]
    .filter(Boolean)
    .join("\n");

  if (/Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import/i.test(text)) {
    return {
      kind: "import-error",
      summary: `Import/module resolution error:\n${text.slice(0, 1000)}`
    };
  }

  if (/SyntaxError|Transform failed/i.test(text)) {
    return {
      kind: "syntax-error",
      summary: `Syntax/transform error:\n${text.slice(0, 1000)}`
    };
  }

  if (/AssertionError|expected .+ to /i.test(text)) {
    return {
      kind: "assertion-failure",
      summary: `Assertion mismatch:\n${text.slice(0, 1000)}`
    };
  }

  return {
    kind: "runtime-error",
    summary: `Runtime error:\n${text.slice(0, 1000)}`
  };
}

const MUTATION_OPERATORS: Array<{
  pattern: RegExp;
  replace: string;
  label: string;
}> = [
  { pattern: /===/, replace: "!==", label: "Replace === with !==" },
  { pattern: /!==/, replace: "===", label: "Replace !== with ===" },
  { pattern: />=/, replace: "<", label: "Replace >= with <" },
  { pattern: /<=/, replace: ">", label: "Replace <= with >" },
  { pattern: /&&/, replace: "||", label: "Replace && with ||" },
  { pattern: /\breturn true\b/, replace: "return false", label: "Flip return true to false" },
  { pattern: /\breturn false\b/, replace: "return true", label: "Flip return false to true" }
];

/**
 * Generates deterministic single-line code mutants for mutation testing evaluation.
 */
export function generateCodeMutants(
  sourceCode: string,
  maxMutants = 5
): CodeMutant[] {
  const lines = sourceCode.split(/\r?\n/);
  const mutants: CodeMutant[] = [];

  for (let i = 0; i < lines.length && mutants.length < maxMutants; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (
      !trimmed ||
      trimmed.startsWith("import ") ||
      trimmed.startsWith("type ") ||
      trimmed.startsWith("export type ") ||
      trimmed.startsWith("interface ") ||
      trimmed.startsWith("export interface ") ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("/*")
    ) {
      continue;
    }

    for (const op of MUTATION_OPERATORS) {
      if (op.pattern.test(line)) {
        const mutatedLine = line.replace(op.pattern, op.replace);
        if (mutatedLine !== line) {
          const copy = [...lines];
          copy[i] = mutatedLine;
          mutants.push({
            id: `M${mutants.length + 1}`,
            description: op.label,
            line: i + 1,
            mutatedCode: copy.join("\n")
          });
          break;
        }
      }
    }
  }

  return mutants;
}

/**
 * Evaluates test strength by running injected mutants in isolated Docker containers
 * and checking whether the generated tests fail (kill the mutant).
 */
export async function evaluateMutationTesting(options: {
  repositoryPath: string;
  targetFile: SourceFile;
  testRelativePath: string;
  testCode: string;
  maxMutants?: number;
  timeoutMs?: number;
  execFn?: DockerTestRunOptions["execFn"];
}): Promise<MutationEvaluationResult> {
  const mutants = generateCodeMutants(
    options.targetFile.content,
    options.maxMutants ?? 5
  );

  if (mutants.length === 0) {
    return {
      totalMutants: 0,
      killedMutants: 0,
      survivedMutants: 0,
      mutationScore: 0,
      details: []
    };
  }

  const details: MutationEvaluationResult["details"] = [];
  let killedMutants = 0;

  for (const mutant of mutants) {
    const output = await runTestsInDocker({
      repositoryPath: options.repositoryPath,
      testRelativePath: options.testRelativePath,
      testCode: options.testCode,
      overrideFiles: { [options.targetFile.path]: mutant.mutatedCode },
      timeoutMs: options.timeoutMs,
      execFn: options.execFn
    });

    const parsed = parseVitestOutput(output);
    const killed = !parsed.passed;
    if (killed) {
      killedMutants++;
    }

    details.push({
      id: mutant.id,
      description: mutant.description,
      line: mutant.line,
      killed
    });
  }

  return {
    totalMutants: mutants.length,
    killedMutants,
    survivedMutants: mutants.length - killedMutants,
    mutationScore: killedMutants / mutants.length,
    details
  };
}

/**
 * End-to-end autonomous test engineer loop:
 * analyze gaps -> generate tests -> validate syntax -> run in Docker -> diagnose & repair -> optional mutation check.
 */
export async function runAutonomousTestEngineer(
  options: AutonomousTestOptions
): Promise<AutonomousTestReport> {
  const startTime = Date.now();
  const maxRepairs = options.maxRepairAttempts ?? 2;

  options.onProgress?.(`Analyzing coverage gaps for ${options.targetFile.path}...`);
  let generated = await generateTestsForFile({
    targetFile: options.targetFile,
    existingTestFiles: options.existingTestFiles,
    outputTestPath: options.outputTestPath,
    provider: options.provider,
    model: options.model,
    maxContextTokens: options.maxContextTokens,
    timeoutMs: options.timeoutMs
  });

  if (!options.runInDocker) {
    return {
      targetFile: generated.targetFile,
      outputTestPath: generated.outputTestPath,
      testCode: generated.testCode,
      coveredSymbols: generated.coveredSymbols,
      gaps: generated.gaps,
      executed: false,
      attempts: 0,
      provider: generated.provider,
      model: generated.model,
      durationMs: Date.now() - startTime
    };
  }

  let attempts = 0;
  let lastParsed: ParsedTestResults | undefined;
  let lastDiagnosis: FailureDiagnosis | undefined;

  for (let i = 0; i <= maxRepairs; i++) {
    attempts++;
    options.onProgress?.(
      `Executing generated tests in isolated Docker container (attempt ${attempts}/${maxRepairs + 1})...`
    );

    const runOutput = await runTestsInDocker({
      repositoryPath: options.repositoryPath,
      testRelativePath: generated.outputTestPath,
      testCode: generated.testCode,
      timeoutMs: options.timeoutMs,
      withCoverage: options.withCoverage,
      execFn: options.dockerExecFn
    });

    lastParsed = parseVitestOutput(runOutput);
    if (lastParsed.passed) {
      lastDiagnosis = undefined;
      break;
    }

    lastDiagnosis = diagnoseTestFailure(lastParsed, runOutput);
    if (i < maxRepairs) {
      options.onProgress?.(
        `Tests failed (${lastDiagnosis.kind}). Generating improved test...`
      );
      generated = await regenerateImprovedTest({
        targetFile: options.targetFile,
        existingTestFiles: options.existingTestFiles,
        failingTestCode: generated.testCode,
        diagnosis: lastDiagnosis.summary,
        outputTestPath: generated.outputTestPath,
        provider: options.provider,
        model: generated.model,
        maxContextTokens: options.maxContextTokens,
        timeoutMs: options.timeoutMs
      });
    }
  }

  let mutationResult: MutationEvaluationResult | undefined;
  if (options.runMutations && lastParsed?.passed) {
    options.onProgress?.("Running mutation evaluation in Docker...");
    mutationResult = await evaluateMutationTesting({
      repositoryPath: options.repositoryPath,
      targetFile: options.targetFile,
      testRelativePath: generated.outputTestPath,
      testCode: generated.testCode,
      maxMutants: options.maxMutants,
      timeoutMs: options.timeoutMs,
      execFn: options.dockerExecFn
    });
  }

  return {
    targetFile: generated.targetFile,
    outputTestPath: generated.outputTestPath,
    testCode: generated.testCode,
    coveredSymbols: generated.coveredSymbols,
    gaps: generated.gaps,
    executed: true,
    attempts,
    runResult: lastParsed,
    diagnosis: lastDiagnosis,
    mutationResult,
    provider: generated.provider,
    model: generated.model,
    durationMs: Date.now() - startTime
  };
}
