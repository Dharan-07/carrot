import { describe, it, expect, vi } from "vitest";
import type { LLMProvider } from "../../src/ai/llm-provider.js";
import {
  diagnoseTestFailure,
  evaluateMutationTesting,
  generateCodeMutants,
  parseVitestOutput,
  runAutonomousTestEngineer
} from "../../src/testing/test-evaluator.js";

function createMockProvider(responses: string[]): LLMProvider {
  let idx = 0;
  return {
    name: "gemini",
    checkAvailability: vi.fn(),
    selectModel: vi.fn().mockResolvedValue("gemini-flash-lite-latest"),
    complete: vi.fn().mockImplementation(async () => {
      const content = responses[Math.min(idx, responses.length - 1)];
      idx++;
      return {
        provider: "gemini",
        model: "gemini-flash-lite-latest",
        content,
        done: true
      };
    })
  };
}

describe("test-evaluator", () => {
  it("parses Vitest JSON reporter output and coverage percentage", () => {
    const parsed = parseVitestOutput({
      exitCode: 1,
      timedOut: false,
      durationMs: 400,
      stderr: "",
      stdout: [
        JSON.stringify({
          success: false,
          numTotalTests: 2,
          numPassedTests: 1,
          numFailedTests: 1,
          testResults: [
            {
              assertionResults: [
                { fullName: "adds", status: "passed" },
                {
                  fullName: "divides by zero",
                  status: "failed",
                  failureMessages: ["AssertionError: expected Infinity to be 0"]
                }
              ]
            }
          ]
        }),
        "All files | 87.5 | 80 | 100 | 87.5"
      ].join("\n")
    });

    expect(parsed.passed).toBe(false);
    expect(parsed.totalTests).toBe(2);
    expect(parsed.passedTests).toBe(1);
    expect(parsed.failedTests).toBe(1);
    expect(parsed.coveragePercent).toBe(87.5);
    expect(parsed.failures[0].testName).toBe("divides by zero");
  });

  it("classifies test failures accurately", () => {
    expect(
      diagnoseTestFailure(
        { passed: false, totalTests: 0, passedTests: 0, failedTests: 1, failures: [] },
        { exitCode: 1, timedOut: true, durationMs: 60000, stdout: "", stderr: "" }
      ).kind
    ).toBe("timeout");

    expect(
      diagnoseTestFailure(
        {
          passed: false,
          totalTests: 1,
          passedTests: 0,
          failedTests: 1,
          failures: [{ testName: "t", errorMessage: "Cannot find module '../src/x.js'" }]
        },
        { exitCode: 1, timedOut: false, durationMs: 100, stdout: "", stderr: "" }
      ).kind
    ).toBe("import-error");
  });

  it("generates mutants and evaluates mutation kill rate in Docker", async () => {
    const source = [
      "export function isAdult(age: number): boolean {",
      "  if (age >= 18) {",
      "    return true;",
      "  }",
      "  return false;",
      "}"
    ].join("\n");

    const mutants = generateCodeMutants(source, 5);
    expect(mutants.length).toBe(3);

    // Simulate: 2 mutants killed (exitCode 1), 1 survived (exitCode 0)
    const execFn = vi
      .fn()
      // Mutant 1: docker info + docker run (killed)
      .mockResolvedValueOnce({ stdout: "27.1.1", stderr: "" })
      .mockRejectedValueOnce({ code: 1, stdout: '{"success":false,"numTotalTests":1,"numPassedTests":0,"numFailedTests":1}', stderr: "" })
      // Mutant 2: docker info + docker run (killed)
      .mockResolvedValueOnce({ stdout: "27.1.1", stderr: "" })
      .mockRejectedValueOnce({ code: 1, stdout: '{"success":false,"numTotalTests":1,"numPassedTests":0,"numFailedTests":1}', stderr: "" })
      // Mutant 3: docker info + docker run (survived)
      .mockResolvedValueOnce({ stdout: "27.1.1", stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"success":true,"numTotalTests":1,"numPassedTests":1,"numFailedTests":0}', stderr: "" });

    const mutationResult = await evaluateMutationTesting({
      repositoryPath: process.cwd(),
      targetFile: { path: "src/age.ts", content: source },
      testRelativePath: "tests/age.test.ts",
      testCode: 'import { it, expect } from "vitest";\nit("check", () => expect(1).toBe(1));',
      execFn
    });

    expect(mutationResult.totalMutants).toBe(3);
    expect(mutationResult.killedMutants).toBe(2);
    expect(mutationResult.survivedMutants).toBe(1);
    expect(mutationResult.mutationScore).toBeCloseTo(2 / 3);
  });

  it("runs generate -> Docker run -> diagnose -> repair -> pass end-to-end", async () => {
    const provider = createMockProvider([
      JSON.stringify({
        testCode:
          'import { it, expect } from "vitest";\nimport { add } from "../src/math.js";\nit("adds", () => expect(add(1, 2)).toBe(99));',
        coveredSymbols: ["add"]
      }),
      JSON.stringify({
        testCode:
          'import { it, expect } from "vitest";\nimport { add } from "../src/math.js";\nit("adds", () => expect(add(1, 2)).toBe(3));',
        coveredSymbols: ["add"]
      })
    ]);

    const dockerExecFn = vi
      .fn()
      // Attempt 1: docker info + failed run
      .mockResolvedValueOnce({ stdout: "27.1.1", stderr: "" })
      .mockRejectedValueOnce({
        code: 1,
        stdout: JSON.stringify({
          success: false,
          numTotalTests: 1,
          numPassedTests: 0,
          numFailedTests: 1,
          testResults: [
            {
              assertionResults: [
                {
                  fullName: "adds",
                  status: "failed",
                  failureMessages: ["AssertionError: expected 3 to be 99"]
                }
              ]
            }
          ]
        }),
        stderr: ""
      })
      // Attempt 2 (after repair): docker info + passing run
      .mockResolvedValueOnce({ stdout: "27.1.1", stderr: "" })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          success: true,
          numTotalTests: 1,
          numPassedTests: 1,
          numFailedTests: 0
        }),
        stderr: ""
      });

    const report = await runAutonomousTestEngineer({
      repositoryPath: process.cwd(),
      targetFile: {
        path: "src/math.ts",
        content: "export function add(a: number, b: number) { return a + b; }"
      },
      provider,
      runInDocker: true,
      maxRepairAttempts: 2,
      dockerExecFn
    });

    expect(report.executed).toBe(true);
    expect(report.attempts).toBe(2);
    expect(report.runResult?.passed).toBe(true);
    expect(report.testCode).toContain("toBe(3)");
    expect(provider.complete).toHaveBeenCalledTimes(2);
  });

  it("skips Docker execution when runInDocker=false", async () => {
    const provider = createMockProvider([
      JSON.stringify({
        testCode:
          'import { it, expect } from "vitest";\nit("ok", () => expect(1).toBe(1));',
        coveredSymbols: ["fn"]
      })
    ]);

    const report = await runAutonomousTestEngineer({
      repositoryPath: process.cwd(),
      targetFile: { path: "src/fn.ts", content: "export function fn() { return 1; }" },
      provider,
      runInDocker: false
    });

    expect(report.executed).toBe(false);
    expect(report.attempts).toBe(0);
    expect(report.runResult).toBeUndefined();
  });
});
