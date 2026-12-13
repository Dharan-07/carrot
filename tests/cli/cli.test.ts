import { describe, it, expect, vi } from "vitest";
import { resolve } from "node:path";
import {
  createCliProgram,
  resolveReviewMode
} from "../../src/cli/index.js";
import {
  detectApiPresetFromKey,
  promptProviderSelection
} from "../../src/cli/interactive-prompt.js";

describe("resolveReviewMode", () => {
  it("returns 'diff' when --diff is specified", () => {
    expect(resolveReviewMode({ diff: true })).toBe("diff");
  });

  it("returns 'all' when --all is specified", () => {
    expect(resolveReviewMode({ all: true })).toBe("all");
  });

  it("throws when neither --diff nor --all is specified", () => {
    expect(() => resolveReviewMode({})).toThrow(
      "Specify a review mode: --diff or --all."
    );
  });

  it("throws when both --diff and --all are specified", () => {
    expect(() => resolveReviewMode({ diff: true, all: true })).toThrow(
      "Cannot use --diff and --all together."
    );
  });
});

describe("carrot CLI", () => {
  it("runs review --diff and prints summary when changes exist", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    let exitCode = 0;

    const orchestrate = vi.fn().mockImplementation(async (opts) => {
      opts.onProgress?.("Collecting Git changes...");
      return {
        mode: "diff",
        repositoryPath: opts.repositoryPath,
        changes: {
          stagedDiff: "diff",
          unstagedDiff: "",
          untrackedFiles: [{ path: "new.ts", content: "x" }]
        },
        hasChanges: true
      };
    });

    const program = createCliProgram({
      orchestrate,
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
      setExitCode: (code) => {
        exitCode = code;
      }
    });

    await program.parseAsync(["node", "carrot", "review", "--diff", "--path", "."]);

    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "diff",
        repositoryPath: resolve(".")
      })
    );
    expect(logs).toContain("Collecting Git changes...");
    expect(logs.some((line) => line.includes("staged=yes, unstaged=no, untracked=1 file(s)."))).toBe(true);
  });

  it("runs review --diff and prints clean message when no changes exist", async () => {
    const logs: string[] = [];
    const orchestrate = vi.fn().mockResolvedValue({
      mode: "diff",
      repositoryPath: resolve("."),
      changes: {
        stagedDiff: "",
        unstagedDiff: "",
        untrackedFiles: []
      },
      hasChanges: false
    });

    const program = createCliProgram({
      orchestrate,
      log: (msg) => logs.push(msg),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync(["node", "carrot", "review", "--diff"]);

    expect(logs).toContain("No Git changes found (staged, unstaged, or untracked).");
  });

  it("runs review --all and prints scanned file count", async () => {
    const logs: string[] = [];
    const orchestrate = vi.fn().mockResolvedValue({
      mode: "all",
      repositoryPath: resolve("./repo"),
      scan: { rootPath: resolve("./repo"), files: [] },
      fileCount: 12
    });

    const program = createCliProgram({
      orchestrate,
      log: (msg) => logs.push(msg),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync(["node", "carrot", "review", "--all", "--path", "./repo"]);

    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "all",
        repositoryPath: resolve("./repo")
      })
    );
    expect(logs).toContain(
      `Scanned 12 eligible source file(s) in ${resolve("./repo")}.`
    );
  });

  it("logs error and sets exitCode=1 when mode flags are missing or conflicting", async () => {
    const errors: string[] = [];
    let exitCode = 0;

    const program = createCliProgram({
      orchestrate: vi.fn(),
      log: vi.fn(),
      error: (msg) => errors.push(msg),
      setExitCode: (code) => {
        exitCode = code;
      }
    });

    await program.parseAsync(["node", "carrot", "review"]);

    expect(exitCode).toBe(1);
    expect(errors).toEqual(["Error: Specify a review mode: --diff or --all."]);
  });

  it("renders JSON report and writes --out file when report is returned", async () => {
    const logs: string[] = [];
    const writeOutputFile = vi.fn().mockResolvedValue(undefined);
    const orchestrate = vi.fn().mockResolvedValue({
      mode: "diff",
      repositoryPath: resolve("."),
      changes: { stagedDiff: "", unstagedDiff: "diff", untrackedFiles: [] },
      hasChanges: true,
      report: {
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "diff",
        repositoryPath: resolve("."),
        reviewedFiles: ["src/a.ts"],
        findings: [],
        warnings: [],
        batchesProcessed: 1,
        durationMs: 420
      }
    });

    const program = createCliProgram({
      orchestrate,
      writeOutputFile,
      log: (msg) => logs.push(msg),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync([
      "node",
      "carrot",
      "review",
      "--diff",
      "--provider",
      "openai",
      "--model",
      "gpt-4o-mini",
      "--format",
      "json",
      "--out",
      "report.json",
      "--num-ctx",
      "4096"
    ]);

    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "diff",
        runAiReview: true,
        provider: "openai",
        model: "gpt-4o-mini",
        maxContextTokens: 4096,
        onProgress: undefined
      })
    );
    expect(writeOutputFile).toHaveBeenCalledWith(
      resolve("report.json"),
      expect.stringContaining('"totalFindings": 0')
    );
    expect(logs).toContain(`Report written to ${resolve("report.json")}`);
  });

  it("passes runAiReview=false when --collect-only is set", async () => {
    const orchestrate = vi.fn().mockResolvedValue({
      mode: "all",
      repositoryPath: resolve("."),
      scan: { rootPath: resolve("."), files: [] },
      fileCount: 0
    });

    const program = createCliProgram({
      orchestrate,
      log: vi.fn(),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync([
      "node",
      "carrot",
      "review",
      "--all",
      "--collect-only"
    ]);

    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "all",
        runAiReview: false
      })
    );
  });

  it("prompts interactively for API vs Ollama when --provider is omitted in TTY", async () => {
    const promptProvider = vi.fn().mockResolvedValue({
      provider: "api",
      apiKey: "sk-interactive",
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-3.5-flash-lite"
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
      env: {},
      log: vi.fn(),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync(["node", "carrot", "review", "--diff"]);

    expect(promptProvider).toHaveBeenCalledTimes(1);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "api",
        apiKey: "sk-interactive",
        apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-3.5-flash-lite"
      })
    );
  });

  it("skips interactive prompt when -m specifies a cloud model with saved API credentials", async () => {
    const promptProvider = vi.fn();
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
        apiKey: "AIzaSy-saved",
        apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiModel: "gemini-3.5-flash-lite"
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
      "-m",
      "gemini-2.5-pro"
    ]);

    expect(promptProvider).not.toHaveBeenCalled();
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "api",
        model: "gemini-2.5-pro"
      })
    );
  });

  it("skips interactive prompt when --provider is explicitly passed", async () => {
    const promptProvider = vi.fn();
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
      "--provider",
      "ollama"
    ]);

    expect(promptProvider).not.toHaveBeenCalled();
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "ollama" })
    );
  });
});

describe("detectApiPresetFromKey", () => {
  it("auto-detects Gemini, Groq, OpenRouter, and OpenAI from key prefixes", () => {
    expect(detectApiPresetFromKey("AIzaSyTest123")?.label).toBe("Gemini");
    expect(detectApiPresetFromKey("AQ.Ab8RN6Test123")?.label).toBe("Gemini");
    expect(detectApiPresetFromKey("gsk_test123")?.label).toBe("Groq");
    expect(detectApiPresetFromKey("sk-or-v1-abc")?.label).toBe("OpenRouter");
    expect(detectApiPresetFromKey("sk-proj-abc")?.label).toBe("OpenAI");
    expect(detectApiPresetFromKey("custom-token-xyz")).toBeUndefined();
  });
});

describe("promptProviderSelection", () => {
  it("supports selecting API via arrow menu, filters non-text models, and saves key/URL only", async () => {
    const logs: string[] = [];
    const selectChoices = [0, 1, 0]; // 0 = API, 1 = fetched model (gemini-2.5-pro), 0 = Yes (save)
    const select = vi.fn().mockImplementation(async () => selectChoices.shift() ?? 0);
    const listApiModels = vi
      .fn()
      .mockResolvedValue([
        "models/gemini-2.5-flash-preview-tts",
        "models/gemini-2.5-flash-image",
        "models/text-embedding-004",
        "models/gemini-2.5-pro",
        "models/gemini-flash-latest"
      ]);
    const saveConfig = vi.fn().mockResolvedValue({});

    const result = await promptProviderSelection(
      { env: { CARROT_API_KEY: "AIzaSy-from-env" } },
      { select, ask: vi.fn(), log: (m) => logs.push(m), listApiModels, saveConfig }
    );

    expect(select).toHaveBeenNthCalledWith(1, "Select AI provider:", ["API", "Ollama"]);
    expect(select).toHaveBeenNthCalledWith(2, "Select API model:", [
      "gemini-flash-lite-latest",
      "gemini-2.5-pro",
      "gemini-flash-latest",
      "Enter custom model name"
    ]);
    expect(select).toHaveBeenNthCalledWith(3, "Save API key & URL for future runs?", ["Yes", "No"]);
    expect(logs).toContain("Detected Gemini API from key.");
    expect(saveConfig).toHaveBeenCalledWith({
      apiKey: "AIzaSy-from-env",
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai"
    });
    expect(result).toEqual({
      provider: "api",
      apiKey: "AIzaSy-from-env",
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-pro"
    });
  });

  it("reuses saved API key and URL while letting user choose the model every time", async () => {
    const selectChoices = [0, 1]; // 0 = API, 1 = gemini-flash-lite-latest
    const select = vi.fn().mockImplementation(async () => selectChoices.shift() ?? 0);
    const ask = vi.fn();
    const saveConfig = vi.fn();
    const listApiModels = vi
      .fn()
      .mockResolvedValue(["models/gemini-flash-latest", "models/gemini-flash-lite-latest"]);

    const result = await promptProviderSelection(
      {
        env: {},
        savedConfig: {
          apiKey: "AIzaSy-saved-1234",
          apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai"
        }
      },
      { select, ask, log: vi.fn(), listApiModels, saveConfig }
    );

    expect(select).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
    expect(saveConfig).not.toHaveBeenCalled();
    expect(result).toEqual({
      provider: "api",
      apiKey: "AIzaSy-saved-1234",
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-flash-latest"
    });
  });

  it("shows API service arrow menu when key prefix is unrecognized and supports custom model", async () => {
    // 0 = API, 4 = Custom URL, 1 = Enter custom model name, 1 = No (don't save)
    const selectChoices = [0, 4, 1, 1];
    const select = vi.fn().mockImplementation(async () => selectChoices.shift() ?? 0);
    const answers = ["custom-key-123", "https://my-proxy.example.com/v1", "my-model"];
    const ask = vi.fn().mockImplementation(async () => answers.shift() ?? "");
    const saveConfig = vi.fn();

    const result = await promptProviderSelection(
      { env: {} },
      {
        select,
        ask,
        log: vi.fn(),
        listApiModels: vi.fn().mockResolvedValue([]),
        saveConfig
      }
    );

    expect(select).toHaveBeenNthCalledWith(2, "Select API service:", [
      "OpenAI",
      "Gemini",
      "Groq",
      "OpenRouter",
      "Custom URL"
    ]);
    expect(select).toHaveBeenNthCalledWith(3, "Select API model:", [
      "gpt-4o-mini",
      "Enter custom model name"
    ]);
    expect(result).toEqual({
      provider: "api",
      apiKey: "custom-key-123",
      apiBaseUrl: "https://my-proxy.example.com/v1",
      model: "my-model"
    });
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it("supports selecting Ollama and picking an installed model via arrow menu", async () => {
    const selectChoices = [1, 1]; // 1 = Ollama, 1 = first installed model (index 0 is auto)
    const select = vi.fn().mockImplementation(async () => selectChoices.shift() ?? 0);

    const result = await promptProviderSelection(
      { env: {} },
      {
        select,
        log: vi.fn(),
        listOllamaModels: async () => ["qwen2.5-coder:3b", "qwen2.5-coder:7b"]
      }
    );

    expect(select).toHaveBeenNthCalledWith(2, "Select Ollama model:", [
      "Auto-select best installed",
      "qwen2.5-coder:3b",
      "qwen2.5-coder:7b"
    ]);
    expect(result).toEqual({
      provider: "ollama",
      model: "qwen2.5-coder:3b"
    });
  });

  it("shows fallback preset models when /models returns empty", async () => {
    const selectChoices = [0, 0, 1]; // 0 = API, 0 = first fallback model, 1 = No save
    const select = vi.fn().mockImplementation(async () => selectChoices.shift() ?? 0);

    const result = await promptProviderSelection(
      { env: { CARROT_API_KEY: "AIzaSy-from-env" } },
      {
        select,
        ask: vi.fn(),
        log: vi.fn(),
        listApiModels: vi.fn().mockResolvedValue([]),
        saveConfig: vi.fn()
      }
    );

    expect(select).toHaveBeenNthCalledWith(2, "Select API model:", [
      "gemini-flash-lite-latest",
      "gemini-flash-latest",
      "gemini-3.5-flash-lite",
      "Enter custom model name"
    ]);
    expect(result.model).toBe("gemini-flash-lite-latest");
  });

  it("throws on invalid provider index", async () => {
    await expect(
      promptProviderSelection(
        { env: {} },
        { select: vi.fn().mockResolvedValue(5), log: vi.fn() }
      )
    ).rejects.toThrow("Invalid provider index");
  });
});

describe("carrot config commands", () => {
  it("supports config set (with auto-detected endpoint), show (masked), and reset", async () => {
    const logs: string[] = [];
    const saveConfig = vi.fn().mockResolvedValue({});
    const loadConfig = vi.fn().mockResolvedValue({
      defaultProvider: "api",
      apiKey: "AIzaSyD-secret-9999",
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiModel: "gemini-3.5-flash-lite"
    });
    const clearConfig = vi.fn().mockResolvedValue(undefined);

    const program = createCliProgram({
      loadConfig,
      saveConfig,
      clearConfig,
      log: (msg) => logs.push(msg),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync([
      "node",
      "carrot",
      "config",
      "set",
      "--provider",
      "api",
      "--api-key",
      "AIzaSyD-secret-9999"
    ]);
    expect(saveConfig).toHaveBeenCalledWith({
      defaultProvider: "api",
      apiKey: "AIzaSyD-secret-9999",
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiModel: "gemini-flash-lite-latest"
    });

    await program.parseAsync(["node", "carrot", "config", "show"]);
    expect(logs.some((l) => l.includes("AIza...9999"))).toBe(true);
    expect(logs.some((l) => l.includes("AIzaSyD-secret-9999"))).toBe(false);

    await program.parseAsync(["node", "carrot", "config", "reset"]);
    expect(clearConfig).toHaveBeenCalledTimes(1);
  });
});
