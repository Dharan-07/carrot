import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { fetchWithTimeout } from "../../src/ai/http-utils.js";
import { LLMProviderError } from "../../src/ai/llm-provider.js";
import { OpenAICompatibleClient } from "../../src/ai/openai-compatible-client.js";
import {
  buildDiffReviewBatches,
  extractFilesFromDiff
} from "../../src/ai/prompts/review-prompt.js";
import { createCliProgram } from "../../src/cli/index.js";
import { loadCarrotConfig } from "../../src/config/carrot-config.js";
import { collectGitChanges } from "../../src/git/change-collector.js";
import { analyzeSourceAst } from "../../src/intelligence/ast-analyzer.js";
import { buildReviewContext } from "../../src/intelligence/context-builder.js";
import { EmbeddingRetriever } from "../../src/intelligence/embedding-retriever.js";
import { scanRepository } from "../../src/repository/repository-scanner.js";
import {
  generateCodeMutants,
  parseVitestOutput
} from "../../src/testing/test-evaluator.js";
import {
  findCoverageGaps,
  generateTestsForFile
} from "../../src/testing/test-generator.js";
import {
  buildDockerRunArgs,
  runTestsInDocker
} from "../../src/testing/test-runner.js";
import { validateAndFilterFindings } from "../../src/validation/finding-validator.js";

function initGit(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "sim@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Carrot Sim"], { cwd: dir });
}

describe("end-to-end edge-case simulation", () => {
  let baseTempDir: string;

  beforeEach(() => {
    baseTempDir = mkdtempSync(join(tmpdir(), "carrot-sim-"));
  });

  afterEach(() => {
    rmSync(baseTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("handles spaces and '&' in repo path, nested subdir --path, and skips lockfiles", async () => {
    const weirdRepo = join(baseTempDir, "AL&QN sim_repo");
    const nested = join(weirdRepo, "src", "nested");
    mkdirSync(nested, { recursive: true });
    initGit(weirdRepo);

    writeFileSync(join(weirdRepo, "src", "app.ts"), "export const v = 1;\n");
    writeFileSync(join(weirdRepo, "package-lock.json"), '{"lockfileVersion": 3}\n');
    execFileSync("git", ["add", "."], { cwd: weirdRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: weirdRepo });

    // Modify tracked file and add untracked file at root while passing nested path
    writeFileSync(join(weirdRepo, "src", "app.ts"), "export const v = 2;\n");
    writeFileSync(join(nested, "leaf.ts"), "export const leaf = true;\n");

    const changes = await collectGitChanges(nested);
    expect(changes.unstagedDiff).toContain("src/app.ts");
    expect(changes.untrackedFiles).toEqual([
      { path: "src/nested/leaf.ts", content: "export const leaf = true;\n" }
    ]);

    const scan = await scanRepository(nested);
    expect(scan.files.map((f) => f.path)).toEqual([
      "src/app.ts",
      "src/nested/leaf.ts"
    ]);
  });

  it("collects changes cleanly on a brand-new git init repo with zero commits", async () => {
    const emptyRepo = join(baseTempDir, "zero-commits");
    mkdirSync(emptyRepo, { recursive: true });
    initGit(emptyRepo);

    writeFileSync(join(emptyRepo, "staged.ts"), "export const s = 1;\n");
    execFileSync("git", ["add", "staged.ts"], { cwd: emptyRepo });
    writeFileSync(join(emptyRepo, "untracked.ts"), "export const u = 2;\n");

    const changes = await collectGitChanges(emptyRepo);
    expect(changes.stagedDiff).toContain("staged.ts");
    expect(changes.untrackedFiles).toHaveLength(1);
  });

  it("extracts deleted files from diffs and splits multi-file diffs without truncating files", () => {
    const deletedDiff = [
      "diff --git a/src/removed.ts b/src/removed.ts",
      "deleted file mode 100644",
      "--- a/src/removed.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export const old = 1;"
    ].join("\n");

    expect(extractFilesFromDiff(deletedDiff)).toEqual(["src/removed.ts"]);

    const makeFileDiff = (name: string) =>
      [
        `diff --git a/${name} b/${name}`,
        `--- a/${name}`,
        `+++ b/${name}`,
        "@@ -1,5 +1,5 @@",
        ...Array.from({ length: 20 }, (_, i) => `+export const line_${i} = "${"x".repeat(40)}";`)
      ].join("\n");

    const bigUnstagedDiff = [
      makeFileDiff("src/f1.ts"),
      makeFileDiff("src/f2.ts"),
      makeFileDiff("src/f3.ts"),
      makeFileDiff("src/f4.ts")
    ].join("\n");

    const batches = buildDiffReviewBatches(
      { stagedDiff: "", unstagedDiff: bigUnstagedDiff, untrackedFiles: [] },
      1800,
      1024
    );

    expect(batches.length).toBeGreaterThan(1);
    const coveredFiles = batches.flatMap((b) => b.validFiles);
    expect(coveredFiles).toEqual(["src/f1.ts", "src/f2.ts", "src/f3.ts", "src/f4.ts"]);
    expect(batches.every((b) => !b.truncated)).toBe(true);
  });

  it("parses regex literals and nested template expressions without breaking AST braces", () => {
    const tricky = [
      "export function parsePattern(input: string): boolean {",
      '  const re = /["\'{}\\/]/g;',
      "  const label = `value=${JSON.stringify({ nested: { ok: true } })}`;",
      "  return re.test(input) && label.length > 0;",
      "}",
      "",
      "export class AfterRegex {",
      "  run() { return 42; }",
      "}"
    ].join("\r\n");

    const ast = analyzeSourceAst("src/tricky.ts", tricky);
    expect(ast.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual([
      "function:parsePattern",
      "class:AfterRegex",
      "method:run"
    ]);
  });

  it("fails fast on hard quota 429, respects Retry-After on transient 429, and normalizes baseUrl", async () => {
    // 1. Hard quota 429 should NOT waste retries
    const quotaFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "quota exceeded" } }), {
        status: 429
      })
    );
    const sleepFn = vi.fn();
    await expect(
      fetchWithTimeout({
        provider: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        path: "/chat/completions",
        timeoutMs: 5000,
        fetchFn: quotaFetch,
        sleepFn
      })
    ).rejects.toThrow("HTTP 429");
    expect(quotaFetch).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();

    // 2. Transient 429 with Retry-After header retries after header duration
    const rateFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("Slow down", { status: 429, headers: { "Retry-After": "2" } })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 })
      );
    const rateSleep = vi.fn().mockResolvedValue(undefined);
    const res = await fetchWithTimeout({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      path: "/chat/completions",
      timeoutMs: 5000,
      fetchFn: rateFetch,
      sleepFn: rateSleep
    });
    expect(rateSleep).toHaveBeenCalledWith(2000, undefined);
    expect(await res.json()).toEqual({ ok: true });

    // 3. Normalizes accidental /chat/completions suffix & reports finish_reason=length clearly
    const clientFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "gpt-4o-mini",
          choices: [{ message: { content: null }, finish_reason: "length" }]
        }),
        { status: 200 }
      )
    );
    const client = new OpenAICompatibleClient({
      baseUrl: "https://api.openai.com/v1/chat/completions/",
      apiKey: "sk-test",
      fetchFn: clientFetch
    });
    await expect(
      client.complete({ messages: [{ role: "user", content: "hi" }] })
    ).rejects.toThrow("finish_reason=length");
    expect(clientFetch).toHaveBeenCalledWith(
      "https://api.openai.com/v1/chat/completions",
      expect.anything()
    );
  });

  it("normalizes line ranges and severity aliases in validator", () => {
    const raw = JSON.stringify({
      findings: [
        {
          severity: "warning",
          category: "bug",
          file: "src/app.ts",
          line: "12-15",
          title: "Unchecked index",
          evidence: "arr[0].id",
          description: "Array may be empty before indexing.",
          suggestion: "Check arr.length > 0 first."
        },
        {
          severity: "error",
          category: "security",
          file: "src/app.ts",
          line: "L25",
          title: "Unsafe eval",
          evidence: "eval(input)",
          description: "Executing untrusted input with eval.",
          suggestion: "Replace eval with a safe parser."
        }
      ]
    });

    const validated = validateAndFilterFindings(raw, ["src/app.ts"]);
    expect(validated.findings).toHaveLength(2);
    expect(validated.findings[0]).toMatchObject({ severity: "high", line: 25 });
    expect(validated.findings[1]).toMatchObject({ severity: "medium", line: 12 });
  });

  it("recovers from corrupted config.json and supports --choose-model and --timeout CLI flags", async () => {
    const badConfigPath = join(baseTempDir, "corrupt-config.json");
    writeFileSync(badConfigPath, "{ invalid json !!!");
    await expect(loadCarrotConfig(badConfigPath)).resolves.toEqual({});

    const promptProvider = vi.fn().mockResolvedValue({
      provider: "api",
      apiKey: "AQ.saved",
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-flash"
    });
    const orchestrate = vi.fn().mockResolvedValue({
      mode: "diff",
      repositoryPath: resolve("."),
      changes: { stagedDiff: "", unstagedDiff: "", untrackedFiles: [] },
      hasChanges: false
    });

    const program = createCliProgram({
      orchestrate,
      promptProvider,
      isInteractive: true,
      loadConfig: async () => ({
        apiKey: "AQ.saved",
        apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiModel: "gemini-flash-latest"
      }),
      env: {},
      log: vi.fn(),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync([
      "node",
      "carrot",
      "review",
      "--diff",
      "--choose-model",
      "--timeout",
      "180000"
    ]);

    expect(promptProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        savedConfig: expect.objectContaining({
          apiKey: "AQ.saved",
          apiModel: undefined
        })
      })
    );
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "api",
        model: "gemini-2.5-flash",
        timeoutMs: 180000
      })
    );
  });

  it("auto-creates missing nested directories when writing --write test files and rejects directory --file", async () => {
    const repo = join(baseTempDir, "write-nested");
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    initGit(repo);
    writeFileSync(
      join(repo, "src", "deep", "calc.ts"),
      "export function square(n: number) { return n * n; }\n"
    );

    const errors: string[] = [];
    let exitCode = 0;

    const program = createCliProgram({
      resolveProvider: async () => ({
        name: "ollama",
        checkAvailability: vi.fn(),
        selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
        complete: vi.fn().mockResolvedValue({
          provider: "ollama",
          model: "qwen2.5-coder:3b",
          content:
            '```ts\nimport { it, expect } from "vitest";\nimport { square } from "../../src/deep/calc.js";\nit("squares", () => expect(square(3)).toBe(9));\n```',
          done: true
        })
      }),
      log: vi.fn(),
      error: (msg) => errors.push(msg),
      setExitCode: (code) => {
        exitCode = code;
      }
    });

    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--file",
      "src/deep/calc.ts",
      "--path",
      repo,
      "--provider",
      "ollama",
      "--write"
    ]);

    const expectedOut = join(repo, "tests", "deep", "calc.test.ts");
    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(existsSync(expectedOut)).toBe(true);
    expect(readFileSync(expectedOut, "utf8")).toContain("expect(square(3)).toBe(9)");

    // Passing a directory as --file should fail with clear message
    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--file",
      "src/deep",
      "--path",
      repo,
      "--provider",
      "ollama"
    ]);
    expect(exitCode).toBe(1);
    expect(errors[0]).toContain("Target path is a directory, not a file");
  });

  it("rejects unsupported/empty files in test generator and unsafe paths in Docker runner", async () => {
    const fakeProvider = {
      name: "ollama",
      checkAvailability: vi.fn(),
      selectModel: vi.fn(),
      complete: vi.fn()
    };

    await expect(
      generateTestsForFile({
        targetFile: { path: "README.md", content: "# Docs" },
        provider: fakeProvider
      })
    ).rejects.toThrow("only supported for TypeScript and JavaScript");

    await expect(
      generateTestsForFile({
        targetFile: { path: "src/empty.ts", content: "   \n  " },
        provider: fakeProvider
      })
    ).rejects.toThrow("empty source file");

    expect(() =>
      buildDockerRunArgs({
        repositoryPath: baseTempDir,
        stagedTestPath: join(baseTempDir, "t.test.ts"),
        testRelativePath: "../../evil.test.ts"
      })
    ).toThrow("Unsafe container mount path");

    await expect(
      runTestsInDocker({
        repositoryPath: baseTempDir,
        testRelativePath: "tests/a.test.ts",
        testCode: "   "
      })
    ).rejects.toThrow("empty test code");
  });

  it("parses Vitest JSON safely with trailing braces and detects arrow functions with inline return types", () => {
    const stdout = [
      JSON.stringify({
        success: true,
        numTotalTests: 3,
        numPassedTests: 3,
        numFailedTests: 0,
        testResults: []
      }),
      "Warning: extra log { not: json, line: 2 }"
    ].join("\n");

    const parsed = parseVitestOutput({
      exitCode: 0,
      timedOut: false,
      durationMs: 120,
      stdout,
      stderr: ""
    });
    expect(parsed.passed).toBe(true);
    expect(parsed.totalTests).toBe(3);

    const tsCode = [
      'export type Check = { ok: boolean };',
      'export const cfg = { a: 1 };',
      'export const buildResult = (x: number): { ok: boolean } => {',
      '  if (x === 0) return { ok: false };',
      '  return { ok: true };',
      '};'
    ].join("\n");

    const ast = analyzeSourceAst("src/arrow.ts", tsCode);
    expect(ast.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual([
      "type:Check",
      "function:buildResult"
    ]);

    const mutants = generateCodeMutants(tsCode, 5);
    expect(mutants.every((m) => m.line >= 4)).toBe(true);
  });

  it("rejects invalid CLI flag values cleanly with exitCode=1", async () => {
    for (const args of [
      ["review", "--diff", "--num-ctx", "abc"],
      ["review", "--diff", "--timeout", "0"],
      ["review", "--diff", "--format", "xml"],
      ["review", "--diff", "--provider", "unknown"]
    ]) {
      const errors: string[] = [];
      let exitCode = 0;
      const program = createCliProgram({
        orchestrate: vi.fn(),
        log: vi.fn(),
        error: (m) => errors.push(m),
        setExitCode: (c) => {
          exitCode = c;
        }
      });

      await program.parseAsync(["node", "carrot", ...args]);
      expect(exitCode).toBe(1);
      expect(errors[0]).toMatch(/^Error:/);
    }
  });

  it("handles git renames, binary-only diffs, backslash target paths, and exact index.ts coverage gaps", async () => {
    const renameAndBinaryDiff = [
      "diff --git a/src/old-name.ts b/src/new-name.ts",
      "similarity index 100%",
      "rename from src/old-name.ts",
      "rename to src/new-name.ts",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "new file mode 100644",
      "index 0000000..1111111",
      "Binary files /dev/null and b/assets/logo.png differ"
    ].join("\n");

    expect(extractFilesFromDiff(renameAndBinaryDiff)).toContain("src/new-name.ts");

    const binaryOnlyBatches = buildDiffReviewBatches({
      stagedDiff:
        "diff --git a/assets/logo.png b/assets/logo.png\nBinary files /dev/null and b/assets/logo.png differ",
      unstagedDiff: "",
      untrackedFiles: []
    });
    expect(binaryOnlyBatches).toEqual([]);

    // Coverage gap on src/ai/index.ts must not match unrelated tests merely mentioning "index"
    const gaps = findCoverageGaps(
      {
        path: "src/ai/index.ts",
        content: "export function bootAi() { return true; }"
      },
      [
        {
          path: "tests/other/array.test.ts",
          content: 'it("checks index of item", () => { const bootAi = 1; expect(bootAi).toBe(1); });'
        }
      ]
    );
    expect(gaps.relatedTestFiles).toEqual([]);
    expect(gaps.untestedSymbols.map((s) => s.name)).toEqual(["bootAi"]);

    // Context builder must exclude target files even with Windows backslashes
    const built = await buildReviewContext({
      targetFiles: ["src/auth.ts"],
      repositoryFiles: [
        { path: "src\\auth.ts", content: "export function auth() { return 1; }" },
        { path: "src\\helper.ts", content: "export function helper() { return 2; }" }
      ],
      queryText: "auth helper",
      useEmbeddings: true,
      retriever: new EmbeddingRetriever({
        embedFn: async (texts) => texts.map(() => [1, 0])
      })
    });
    expect(built.retrievedChunks.every((c) => !c.chunk.file.includes("auth.ts"))).toBe(true);
  });

  it("blocks --mutate/--coverage without --run, --out traversal, and auto-mode ollamaModel leakage", async () => {
    const errors: string[] = [];
    let exitCode = 0;

    const program = createCliProgram({
      readSourceFile: async () => "export const x = 1;",
      log: vi.fn(),
      error: (m) => errors.push(m),
      setExitCode: (c) => {
        exitCode = c;
      }
    });

    await program.parseAsync(["node", "carrot", "test", "--file", "src/x.ts", "--mutate"]);
    expect(exitCode).toBe(1);
    expect(errors[0]).toContain("--mutate and --coverage require --run");

    const repo = join(baseTempDir, "out-guard");
    mkdirSync(join(repo, "src"), { recursive: true });
    initGit(repo);
    writeFileSync(join(repo, "src", "x.ts"), "export function fn() { return 1; }\n");

    const errors2: string[] = [];
    let exitCode2 = 0;
    const program2 = createCliProgram({
      resolveProvider: vi.fn(),
      log: vi.fn(),
      error: (m) => errors2.push(m),
      setExitCode: (c) => {
        exitCode2 = c;
      }
    });

    await program2.parseAsync([
      "node",
      "carrot",
      "test",
      "--file",
      "src/x.ts",
      "--path",
      repo,
      "--out",
      "../../evil.test.ts"
    ]);
    expect(exitCode2).toBe(1);
    expect(errors2[0]).toContain("must be inside repository root");

    // In non-TTY auto mode, saved ollamaModel must NOT be pre-bound in case auto falls back to API
    const orchestrate = vi.fn().mockResolvedValue({
      mode: "diff",
      repositoryPath: resolve("."),
      changes: { stagedDiff: "", unstagedDiff: "", untrackedFiles: [] },
      hasChanges: false
    });
    const program3 = createCliProgram({
      orchestrate,
      isInteractive: false,
      loadConfig: async () => ({
        apiKey: "AIzaSy-key",
        ollamaModel: "qwen2.5-coder:3b"
      }),
      env: {},
      log: vi.fn(),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program3.parseAsync(["node", "carrot", "review", "--diff"]);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "auto",
        model: undefined
      })
    );
  });
});
