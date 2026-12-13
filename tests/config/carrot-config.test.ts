import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearCarrotConfig,
  loadCarrotConfig,
  maskApiKey,
  saveCarrotConfig
} from "../../src/config/carrot-config.js";

describe("carrot-config", () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "carrot-config-"));
    configPath = join(tempDir, ".carrot", "config.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("returns empty object when config file does not exist", async () => {
    await expect(loadCarrotConfig(configPath)).resolves.toEqual({});
  });

  it("saves, merges, loads, and clears persistent configuration", async () => {
    await saveCarrotConfig(
      {
        apiKey: "sk-secret-123456",
        apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiModel: "gemini-3.5-flash-lite"
      },
      configPath
    );

    const merged = await saveCarrotConfig(
      { defaultProvider: "api" },
      configPath
    );

    expect(merged).toEqual({
      apiKey: "sk-secret-123456",
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiModel: "gemini-3.5-flash-lite",
      defaultProvider: "api"
    });

    await expect(loadCarrotConfig(configPath)).resolves.toEqual(merged);

    await clearCarrotConfig(configPath);
    await expect(loadCarrotConfig(configPath)).resolves.toEqual({});
  });

  it("masks API keys safely for display", () => {
    expect(maskApiKey(undefined)).toBe("(not set)");
    expect(maskApiKey("short")).toBe("****");
    expect(maskApiKey("AIzaSyD-example-1234")).toBe("AIza...1234");
  });
});
