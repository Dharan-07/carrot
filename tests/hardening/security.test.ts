import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout, validateHttpBaseUrl } from "../../src/ai/http-utils.js";
import { OllamaClient } from "../../src/ai/ollama-client.js";
import { OpenAICompatibleClient } from "../../src/ai/openai-compatible-client.js";
import { createCliProgram, parsePositiveIntOption } from "../../src/cli/index.js";
import {
  loadProjectConfig,
  resolveEffectiveConfig
} from "../../src/config/carrot-config.js";
import { buildDockerRunArgs, runTestsInDocker } from "../../src/testing/test-runner.js";
import { createLogger, maskSensitiveText } from "../../src/utils/logger.js";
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
});
