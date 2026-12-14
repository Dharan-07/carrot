import { describe, it, expect, vi } from "vitest";
import { getDockerRunnerBundle } from "../../src/testing/docker-vitest-shim.js";
import {
  buildDockerRunArgs,
  checkDockerAvailability,
  runTestsInDocker
} from "../../src/testing/test-runner.js";

describe("test-runner (Docker isolation)", () => {
  it("builds strict Docker isolation flags (--network none, read-only repo, CPU/RAM/PID caps)", () => {
    const args = buildDockerRunArgs({
      repositoryPath: "/repo",
      testRelativePath: "tests/math.test.ts",
      stageDir: "/tmp/stage",
      stagedOverrides: [
        { hostPath: "/tmp/stage/overlay/src/math.ts", containerRelPath: "src/math.ts" }
      ],
      withCoverage: true
    });

    expect(args).toContain("--rm");
    expect(args).toContain("--network");
    expect(args[args.indexOf("--network") + 1]).toBe("none");
    expect(args).toContain("--cap-drop");
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args).toContain("--memory");
    expect(args).toContain("--cpus");
    expect(args).toContain("--pids-limit");
    expect(args.some((a) => a.endsWith(":/workspace:ro"))).toBe(true);
    expect(args.some((a) => a.endsWith(":/carrot-stage:ro"))).toBe(true);
    expect(args.some((a) => a.includes(":/workspace/tests/"))).toBe(false);
    expect(args).toContain("node");
    expect(args).toContain("/carrot-stage/runner/register.mjs");
    expect(args).toContain("/carrot-stage/runner/run.mjs");
    expect(args).toContain("tests/math.test.ts");
  });

  it("detects Docker availability cleanly", async () => {
    const okExec = vi.fn().mockResolvedValue({ stdout: "27.1.1\n", stderr: "" });
    await expect(checkDockerAvailability(okExec)).resolves.toEqual({
      available: true,
      version: "27.1.1"
    });

    const failExec = vi.fn().mockRejectedValue(new Error("daemon not running"));
    const unavailable = await checkDockerAvailability(failExec);
    expect(unavailable.available).toBe(false);
    expect(unavailable.error).toContain("Docker is unavailable");
  });

  it("stages tests, executes inside Docker, and handles non-zero exit codes", async () => {
    const execFn = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "27.1.1\n", stderr: "" })
      .mockResolvedValueOnce({
        stdout: '{"success":true,"numTotalTests":1,"numPassedTests":1,"numFailedTests":0}',
        stderr: ""
      });

    const res = await runTestsInDocker({
      repositoryPath: process.cwd(),
      testRelativePath: "tests/sample.test.ts",
      testCode: 'import { it, expect } from "vitest";\nit("ok", () => expect(1).toBe(1));',
      execFn
    });

    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.stdout).toContain('"success":true');
    expect(execFn).toHaveBeenCalledTimes(2);
    const runArgs = execFn.mock.calls[1][1] as string[];
    expect(runArgs.some((a) => a.endsWith(":/carrot-stage:ro"))).toBe(true);
    expect(runArgs).toContain("/carrot-stage/runner/run.mjs");
  });

  it("throws when Docker is unavailable instead of falling back to host execution", async () => {
    const execFn = vi.fn().mockRejectedValue(new Error("not installed"));

    await expect(
      runTestsInDocker({
        repositoryPath: process.cwd(),
        testRelativePath: "tests/sample.test.ts",
        testCode: "it('x', () => expect(1).toBe(1))",
        execFn
      })
    ).rejects.toThrow("Docker is unavailable");
  });

  it("provides pure-Node ESM runner bundle scripts for Alpine Docker", () => {
    const bundle = getDockerRunnerBundle();
    expect(Object.keys(bundle).sort()).toEqual([
      "loader.mjs",
      "register.mjs",
      "run.mjs",
      "vitest-shim.mjs"
    ]);
    expect(bundle["register.mjs"]).toContain("register(");
    expect(bundle["vitest-shim.mjs"]).toContain("export function expect");
    expect(bundle["run.mjs"]).toContain("node:test");
  });
});
