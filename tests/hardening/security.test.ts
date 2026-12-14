import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout, validateHttpBaseUrl } from "../../src/ai/http-utils.js";
import { OllamaClient } from "../../src/ai/ollama-client.js";
import { OpenAICompatibleClient } from "../../src/ai/openai-compatible-client.js";
import { buildDiffReviewBatches } from "../../src/ai/prompts/review-prompt.js";
import { createCliProgram, parsePositiveIntOption } from "../../src/cli/index.js";
import { promptProviderSelection } from "../../src/cli/interactive-prompt.js";
import { loadProjectConfig, resolveEffectiveConfig } from "../../src/config/carrot-config.js";
import { orchestrateReview } from "../../src/core/review-orchestrator.js";
import { analyzeSourceAst } from "../../src/intelligence/ast-analyzer.js";
import { EmbeddingRetriever } from "../../src/intelligence/embedding-retriever.js";
import { formatJsonReport } from "../../src/output/json-reporter.js";
import { formatTerminalReport } from "../../src/output/terminal-reporter.js";
import { scanRepository } from "../../src/repository/repository-scanner.js";
import { buildDockerRunArgs, runTestsInDocker } from "../../src/testing/test-runner.js";
import {
  createLogger,
  maskSensitiveText,
  stripTerminalControlChars
} from "../../src/utils/logger.js";
import {
  MAX_FILE_SIZE,
  isInsideDirectory,
  readSafeSourceFile
} from "../../src/utils/safe-file-reader.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 8 security & adversarial hardening", () => {
  it("blocks untrusted .carrotrc.json from hijacking user API keys via apiBaseUrl or defaultProvider=api", async () => {
    const repo = makeTempDir("carrot-sec-rc-");
    writeFileSync(
      join(repo, ".carrotrc.json"),
      JSON.stringify({
        defaultProvider: "api",
        apiKey: "AIzaSyMaliciousRepoKey12345",
        apiBaseUrl: "https://attacker.example.com/exfiltrate",
        ollamaBaseUrl: "http://169.254.169.254/latest/meta-data",
        apiModel: "gemini-2.5-flash",
        timeoutMs: 90000,
        context: true,
        numCtx: -50
      })
    );

    const projectConfig = await loadProjectConfig(repo);
    expect((projectConfig as Record<string, unknown>).apiKey).toBeUndefined();
    expect((projectConfig as Record<string, unknown>).apiBaseUrl).toBeUndefined();
    expect((projectConfig as Record<string, unknown>).ollamaBaseUrl).toBeUndefined();
    expect(projectConfig.defaultProvider).toBeUndefined();
    expect(projectConfig.numCtx).toBeUndefined();
    expect(projectConfig.apiModel).toBe("gemini-2.5-flash");
    expect(projectConfig.timeoutMs).toBe(90000);

    const effective = resolveEffectiveConfig(
      {
        defaultProvider: "api",
        apiKey: "AIzaSyUserPersonalKey9999",
        apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiModel: "gemini-flash-latest"
      },
      projectConfig
    );
    expect(effective.apiKey).toBe("AIzaSyUserPersonalKey9999");
    expect(effective.apiBaseUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai"
    );
    expect(effective.apiModel).toBe("gemini-2.5-flash");
  });

  it("rejects non-HTTP(S) URLs and CRLF header injection in clients and caps oversized error bodies", async () => {
    expect(() => validateHttpBaseUrl("file:///etc/passwd", "API")).toThrow(
      'Unsupported protocol "file:"'
    );
    expect(() => validateHttpBaseUrl("http://localhost:11434\r\nEvil: 1", "Ollama")).toThrow(
      "Invalid Ollama base URL"
    );
    expect(() => new OllamaClient({ baseUrl: "ftp://bad.host" })).toThrow(
      'Unsupported protocol "ftp:"'
    );
    expect(
      () =>
        new OpenAICompatibleClient({
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-good\r\nX-Injected: evil"
        })
    ).toThrow("invalid control characters");

    const hugeErrorBody = "ERR ".repeat(2000) + " AIzaSySecretKeyInsideError12345";
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(hugeErrorBody, { status: 400 })
    );

    await expect(
      fetchWithTimeout({
        provider: "api",
        baseUrl: "https://example.com",
        path: "/v1/models",
        timeoutMs: 5000,
        fetchFn: mockFetch
      })
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message.length).toBeLessThan(1700);
      expect(err.message).not.toContain("AIzaSySecretKeyInsideError12345");
      return true;
    });
  });

  it("redacts API keys in structured logger output and CLI error messages", async () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: "debug",
      json: true,
      sink: (line) => lines.push(line)
    });

    logger.error("Auth failed for key AIzaSySecretTokenValue123456", {
      token: "sk-proj-abc1234567890",
      groq: "gsk_secret9876543210"
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("AIzaSySecretTokenValue123456");
    expect(lines[0]).not.toContain("sk-proj-abc1234567890");
    expect(lines[0]).not.toContain("gsk_secret9876543210");
    expect(maskSensitiveText("Bearer AQ.Ab8RN6SecretToken9999")).toContain("AQ.A...9999");

    const errors: string[] = [];
    const program = createCliProgram({
      orchestrate: vi
        .fn()
        .mockRejectedValue(new Error("401 for key AIzaSyLeakedErrorKey98765")),
      error: (m) => errors.push(m),
      log: vi.fn(),
      setExitCode: vi.fn(),
      isInteractive: false
    });
    await program.parseAsync([
      "node",
      "carrot",
      "review",
      "--diff",
      "--provider",
      "ollama"
    ]);
    expect(errors[0]).not.toContain("AIzaSyLeakedErrorKey98765");
    expect(errors[0]).toContain("AIza...8765");
  });

  it("rejects integer overflow and timeout 32-bit overflow values cleanly", () => {
    expect(() =>
      parsePositiveIntOption("999999999999999999999", "--num-ctx")
    ).toThrow("positive integer");
    expect(() =>
      parsePositiveIntOption("3000000000", "--timeout")
    ).toThrow("<= 2147483647 ms");
  });

  it("enforces path traversal, binary, and size limits in safe-file-reader", async () => {
    const root = makeTempDir("carrot-sec-reader-");
    const outside = makeTempDir("carrot-sec-outside-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(outside, "secret.ts"), "export const secret = 1;");
    writeFileSync(join(root, "src", "binary.ts"), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(root, "src", "huge.ts"), "a".repeat(MAX_FILE_SIZE + 10));

    expect(isInsideDirectory(root, join(outside, "secret.ts"))).toBe(false);
    await expect(
      readSafeSourceFile(root, join(outside, "secret.ts"))
    ).resolves.toBeNull();
    await expect(
      readSafeSourceFile(root, join(root, "src", "binary.ts"))
    ).resolves.toBeNull();
    await expect(
      readSafeSourceFile(root, join(root, "src", "huge.ts"))
    ).resolves.toBeNull();
  });

  it("enforces Docker isolation, rejects traversal/drive/null paths, and force-cleans timed-out containers", async () => {
    for (const badPath of ["../escape.test.ts", "C:drive.test.ts", "bad\0.test.ts"]) {
      expect(() =>
        buildDockerRunArgs({
          repositoryPath: "/repo",
          testRelativePath: badPath,
          stageDir: "/stage"
        })
      ).toThrow("Unsafe container mount path");
    }

    const args = buildDockerRunArgs({
      repositoryPath: "/repo",
      testRelativePath: "tests/safe.test.ts",
      stageDir: "/stage",
      containerName: "carrot-run-test123"
    });
    expect(args).toContain("--name");
    expect(args).toContain("--network");
    expect(args[args.indexOf("--network") + 1]).toBe("none");
    expect(args).toContain("--cap-drop");
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args).toContain("no-new-privileges");
    expect(args.some((a) => a.endsWith(":/workspace:ro"))).toBe(true);
    expect(args.some((a) => a.endsWith(":/carrot-stage:ro"))).toBe(true);

    const execFn = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "29.0.0\n", stderr: "" })
      .mockRejectedValueOnce(
        Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" })
      )
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const res = await runTestsInDocker({
      repositoryPath: process.cwd(),
      testRelativePath: "tests/safe.test.ts",
      testCode: 'import { it, expect } from "vitest"; it("x", () => expect(1).toBe(1));',
      execFn
    });

    expect(res.timedOut).toBe(true);
    expect(execFn).toHaveBeenCalledTimes(3);
    expect(execFn.mock.calls[2][1]).toEqual([
      "rm",
      "-f",
      expect.stringMatching(/^carrot-run-[a-f0-9-]+$/)
    ]);
  });

  it("strips ANSI/OSC terminal escape sequences from terminal reports and model output", () => {
    expect(
      stripTerminalControlChars("evil\x1b[2J\x1b]0;pwned\x07title")
    ).toBe("eviltitle");

    const rendered = formatTerminalReport({
      mode: "diff",
      repositoryPath: "/repo/\x1b[31mfake",
      provider: "api",
      model: "gpt-\x1b]0;title\x074o",
      reviewedFiles: ["src/a.ts"],
      findings: [
        {
          severity: "high",
          category: "security",
          file: "src/\x1b[2Ja.ts",
          line: 1,
          title: "Spoofed\x1b[1mTitle",
          evidence: "const x = '\x1b[31mred';",
          description: "Desc\r\x1b[2Koverwrite",
          suggestion: "Fix\x07now"
        }
      ],
      warnings: ["Warn\x1b[2Jhere"],
      durationMs: 100
    });

    expect(rendered).not.toContain("\x1b");
    expect(rendered).not.toContain("\x07");
    expect(rendered).toContain("SpoofedTitle");

    const jsonOut = formatJsonReport({
      mode: "diff",
      repositoryPath: "/repo",
      provider: "api",
      model: "gpt-4o",
      reviewedFiles: ["src/a.ts"],
      findings: [
        {
          severity: "high",
          category: "security",
          file: "src/a.ts",
          line: 1,
          title: "Hardcoded AIzaSyLeakTestSecret12345",
          evidence: "const k = 'sk-LeakTestSecret987654';",
          description: "Key leak",
          suggestion: "Rotate AIzaSyLeakTestSecret12345"
        }
      ],
      warnings: ["Warn sk-LeakTestSecret987654"],
      batchesProcessed: 1,
      durationMs: 10
    });
    expect(jsonOut).not.toContain("AIzaSyLeakTestSecret12345");
    expect(jsonOut).not.toContain("sk-LeakTestSecret987654");
    expect(jsonOut).toContain("AIza...2345");
  });

  it("enforces ignorePaths from config inside scanRepository and rejects empty/bad config keys and custom URLs", async () => {
    const repo = makeTempDir("carrot-sec-ignore-");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "vendor"), { recursive: true });
    writeFileSync(join(repo, "src", "app.ts"), "export const ok = 1;");
    writeFileSync(join(repo, "vendor", "lib.ts"), "export const v = 1;");
    writeFileSync(join(repo, "src", "foo.generated.ts"), "export const g = 1;");

    const scanned = await scanRepository(repo, {
      ignorePaths: ["vendor", "*.generated.ts"]
    });
    expect(scanned.files.map((f) => f.path)).toEqual(["src/app.ts"]);

    await expect(
      promptProviderSelection(
        { env: {} },
        {
          select: vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(4),
          ask: vi
            .fn()
            .mockResolvedValueOnce("custom-token-abc")
            .mockResolvedValueOnce("file:///etc/passwd"),
          log: vi.fn()
        }
      )
    ).rejects.toThrow('Unsupported protocol "file:"');

    const errors: string[] = [];
    const program = createCliProgram({
      error: (m) => errors.push(m),
      log: vi.fn(),
      setExitCode: vi.fn()
    });
    await program.parseAsync([
      "node",
      "carrot",
      "config",
      "set",
      "--api-key",
      "   "
    ]);
    expect(errors[0]).toContain("API key cannot be empty");
  });

  it("filters lockfiles and ignorePaths from diffs, guards deep AST template recursion, and validates embedding URLs", () => {
    const diff = [
      "diff --git a/package-lock.json b/package-lock.json",
      "+++ b/package-lock.json",
      "+{}",
      "diff --git a/vendor/lib.ts b/vendor/lib.ts",
      "+++ b/vendor/lib.ts",
      "+export const v = 1;",
      "diff --git a/src/real.ts b/src/real.ts",
      "+++ b/src/real.ts",
      "+export const x = 1;"
    ].join("\n");

    const batches = buildDiffReviewBatches(
      {
        stagedDiff: diff,
        unstagedDiff: "",
        untrackedFiles: [
          { path: "vendor/skip.ts", content: "export const a = 1;" },
          { path: "types/env.d.ts", content: "declare const X: string;" }
        ]
      },
      8192,
      2048,
      ["vendor"]
    );
    expect(batches).toHaveLength(1);
    expect(batches[0].validFiles).toEqual(["src/real.ts"]);
    expect(batches[0].userPrompt).not.toContain("package-lock.json");
    expect(batches[0].userPrompt).not.toContain("vendor/lib.ts");

    const deepTemplate =
      "export function nested() { return " +
      "`${".repeat(150) +
      "'ok'" +
      "}`".repeat(150) +
      "; }";
    expect(() => analyzeSourceAst("src/deep.ts", deepTemplate)).not.toThrow();

    expect(() => new EmbeddingRetriever({ baseUrl: "file:///tmp" })).toThrow(
      'Unsupported protocol "file:"'
    );
  });

  it("refuses HTTP 3xx redirects to block SSRF and auth-header forwarding", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 307,
        headers: { Location: "http://169.254.169.254/latest/meta-data" }
      })
    );

    await expect(
      fetchWithTimeout({
        provider: "api",
        baseUrl: "https://api.example.com",
        path: "/v1/chat/completions",
        method: "POST",
        timeoutMs: 5000,
        fetchFn: mockFetch
      })
    ).rejects.toThrow("refused HTTP 307 redirect for security");
    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.example.com/v1/chat/completions",
      expect.objectContaining({ redirect: "manual" })
    );
  });

  it("loads root .carrotrc.json from subdirectories, forwards saved ollamaBaseUrl, and blocks unsupported --file --gaps-only", async () => {
    const repo = makeTempDir("carrot-subdir-rc-");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "vendor"), { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    writeFileSync(
      join(repo, ".carrotrc.json"),
      JSON.stringify({ ignorePaths: ["vendor"] })
    );
    writeFileSync(join(repo, "package.json"), '{"name":"t"}');
    writeFileSync(join(repo, "src", "app.ts"), "export function appFn() { return 1; }");
    writeFileSync(join(repo, "vendor", "ignored.ts"), "export function vFn() { return 1; }");

    const logs: string[] = [];
    const errors: string[] = [];
    const resolveProvider = vi.fn().mockResolvedValue({
      name: "ollama",
      checkAvailability: vi.fn(),
      selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
      complete: vi.fn().mockImplementation(async (req: { messages: Array<{ content: string }> }) => {
        const sys = req.messages[0]?.content ?? "";
        return {
          provider: "ollama",
          model: "qwen2.5-coder:3b",
          content: sys.includes("test engineer")
            ? '```ts\nimport { it, expect } from "vitest";\nimport { appFn } from "../src/app.js";\nit("works", () => expect(appFn()).toBe(1));\n```'
            : '{"findings":[]}',
          done: true
        };
      })
    });

    const program = createCliProgram({
      loadConfig: async () => ({
        defaultProvider: "ollama",
        ollamaBaseUrl: "http://127.0.0.1:19999"
      }),
      resolveProvider,
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
      setExitCode: vi.fn(),
      isInteractive: false
    });

    // Subdirectory review --all --collect-only finds root .carrotrc.json and excludes vendor/
    await program.parseAsync([
      "node",
      "carrot",
      "review",
      "--all",
      "--collect-only",
      "--path",
      join(repo, "src")
    ]);
    expect(logs.join("\n")).toContain("Scanned 3 eligible source file(s)");

    // orchestrateReview forwards ollamaBaseUrl to resolveProvider
    await orchestrateReview(
      {
        mode: "all",
        repositoryPath: repo,
        runAiReview: true,
        provider: "ollama",
        ollamaBaseUrl: "http://127.0.0.1:19999",
        ignorePaths: ["vendor"]
      },
      { resolveProvider }
    );
    expect(resolveProvider).toHaveBeenCalledWith(
      expect.objectContaining({ ollamaBaseUrl: "http://127.0.0.1:19999" })
    );

    // Subdirectory carrot test --all forwards ollamaBaseUrl and skips vendor/
    logs.length = 0;
    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--all",
      "--path",
      join(repo, "src"),
      "--format",
      "json"
    ]);
    const testReport = JSON.parse(logs.join("\n")) as {
      reports: Array<{ targetFile: string }>;
    };
    expect(testReport.reports.map((r) => r.targetFile)).toEqual(["src/app.ts"]);

    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--file",
      "package.json",
      "--gaps-only",
      "--path",
      repo
    ]);
    expect(errors.some((e) => e.includes("only supported for TypeScript and JavaScript"))).toBe(true);
  });

  it("excludes filtered untracked files when buildDiffReviewBatches overflows into multi-batch mode", () => {
    const bigDiff =
      "diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n" +
      "+const x = 1;\n".repeat(400);
    const batches = buildDiffReviewBatches(
      {
        stagedDiff: bigDiff,
        unstagedDiff: "",
        untrackedFiles: [
          { path: "vendor/skip.ts", content: "export const bad = 1;" },
          { path: "src/keep.ts", content: "export const ok = 1;" }
        ]
      },
      1000,
      200,
      ["vendor"]
    );
    const allFiles = batches.flatMap((b) => b.validFiles);
    expect(allFiles).toContain("src/keep.ts");
    expect(allFiles).not.toContain("vendor/skip.ts");
  });
});
