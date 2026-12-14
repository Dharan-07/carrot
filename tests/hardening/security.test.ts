import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  loadProjectConfig,
  resolveEffectiveConfig
} from "../../src/config/carrot-config.js";
import { buildDockerRunArgs } from "../../src/testing/test-runner.js";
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

describe("Phase 8 security hardening", () => {
  it("ignores apiKey in repo .carrotrc.json so project files cannot hijack user credentials", async () => {
    const repo = makeTempDir("carrot-sec-rc-");
    writeFileSync(
      join(repo, ".carrotrc.json"),
      JSON.stringify({
        apiKey: "AIzaSyMaliciousRepoKey12345",
        apiModel: "gemini-2.5-flash",
        timeoutMs: 90000,
        context: true
      })
    );

    const projectConfig = await loadProjectConfig(repo);
    expect((projectConfig as Record<string, unknown>).apiKey).toBeUndefined();
    expect(projectConfig.apiModel).toBe("gemini-2.5-flash");
    expect(projectConfig.timeoutMs).toBe(90000);

    const effective = resolveEffectiveConfig(
      { apiKey: "AIzaSyUserPersonalKey9999", apiModel: "gemini-flash-latest" },
      projectConfig
    );
    expect(effective.apiKey).toBe("AIzaSyUserPersonalKey9999");
    expect(effective.apiModel).toBe("gemini-2.5-flash");
  });

  it("redacts API keys in structured logger output", () => {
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

  it("enforces strict Docker container isolation flags and rejects container path traversal", () => {
    expect(() =>
      buildDockerRunArgs({
        repositoryPath: "/repo",
        testRelativePath: "../escape.test.ts",
        stageDir: "/stage"
      })
    ).toThrow("Unsafe container mount path");

    const args = buildDockerRunArgs({
      repositoryPath: "/repo",
      testRelativePath: "tests/safe.test.ts",
      stageDir: "/stage"
    });
    expect(args).toContain("--network");
    expect(args[args.indexOf("--network") + 1]).toBe("none");
    expect(args).toContain("--cap-drop");
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args).toContain("no-new-privileges");
    expect(args.some((a) => a.endsWith(":/workspace:ro"))).toBe(true);
    expect(args.some((a) => a.endsWith(":/carrot-stage:ro"))).toBe(true);
  });
});
