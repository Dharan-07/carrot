import { describe, it, expect, vi } from "vitest";
import { resolve } from "node:path";
import {
  createCliProgram,
  resolveReviewMode,
  resolveTestTargetMode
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
        "models/nano-banana-pro-preview",
        "models/gemini-nano-banana-2.1",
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
        listOllamaModels: async () => [
          "qwen2.5-coder:3b",
          "nomic-embed-text:latest",
          "qwen2.5-coder:7b"
        ]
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
      apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai"
    });

    await program.parseAsync(["node", "carrot", "config", "show"]);
    expect(logs.some((l) => l.includes("AIza...9999"))).toBe(true);
    expect(logs.some((l) => l.includes("AIzaSyD-secret-9999"))).toBe(false);

    await program.parseAsync(["node", "carrot", "config", "reset"]);
    expect(clearConfig).toHaveBeenCalledTimes(1);
  });
});

describe("carrot test command", () => {
  it("generates tests for --file and writes output when --write is set", async () => {
    const logs: string[] = [];
    const writeOutputFile = vi.fn().mockResolvedValue(undefined);
    const runTestEngineer = vi.fn().mockResolvedValue({
      targetFile: "src/math.ts",
      outputTestPath: "tests/math.test.ts",
      testCode: 'import { it, expect } from "vitest";\nit("ok", () => expect(1).toBe(1));\n',
      coveredSymbols: ["add"],
      gaps: {
        targetFile: "src/math.ts",
        exportedSymbols: [{ name: "add", kind: "function", startLine: 1, endLine: 1, exported: true }],
        testedSymbols: [],
        untestedSymbols: [{ name: "add", kind: "function", startLine: 1, endLine: 1, exported: true }],
        relatedTestFiles: []
      },
      executed: false,
      attempts: 0,
      provider: "ollama",
      model: "qwen2.5-coder:3b",
      durationMs: 120
    });

    const program = createCliProgram({
      readSourceFile: async () => "export function add(a: number, b: number) { return a + b; }",
      resolveProvider: async () => ({
        name: "ollama",
        checkAvailability: vi.fn(),
        selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
        complete: vi.fn()
      }),
      runTestEngineer,
      writeOutputFile,
      log: (msg) => logs.push(msg),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--file",
      "src/math.ts",
      "--provider",
      "ollama",
      "--write"
    ]);

    expect(runTestEngineer).toHaveBeenCalledWith(
      expect.objectContaining({
        targetFile: expect.objectContaining({ path: "src/math.ts" }),
        runInDocker: false
      })
    );
    expect(writeOutputFile).toHaveBeenCalledWith(
      resolve(process.cwd(), "tests/math.test.ts"),
      expect.stringContaining("expect(1).toBe(1)")
    );
    expect(logs.some((l) => l.includes("Carrot Autonomous Test Engineer"))).toBe(true);
  });

  it("writes to *.generated.test.ts instead of overwriting existing tests unless --force is passed", async () => {
    const writeOutputFile = vi.fn().mockResolvedValue(undefined);
    const runTestEngineer = vi.fn().mockImplementation(async (opts) => ({
      targetFile: opts.targetFile.path,
      outputTestPath: opts.outputTestPath ?? "tests/covered.test.ts",
      testCode: 'import { it, expect } from "vitest";\nit("gap", () => expect(1).toBe(1));\n',
      coveredSymbols: ["missingFn"],
      gaps: {
        targetFile: opts.targetFile.path,
        exportedSymbols: [],
        testedSymbols: [],
        untestedSymbols: [],
        relatedTestFiles: ["tests/covered.test.ts"]
      },
      executed: false,
      attempts: 0,
      provider: "ollama",
      model: "qwen2.5-coder:3b",
      durationMs: 5
    }));

    const scanRepo = async () => ({
      rootPath: "/repo",
      files: [
        {
          path: "src/covered.ts",
          content: "export function ok() { return 1; }\nexport function missingFn() { return 2; }"
        },
        {
          path: "tests/covered.test.ts",
          content: 'import { ok } from "../src/covered.js";\nit("ok", () => expect(ok()).toBe(1));'
        }
      ]
    });

    const program = createCliProgram({
      scanRepo,
      resolveProvider: async () => ({
        name: "ollama",
        checkAvailability: vi.fn(),
        selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
        complete: vi.fn()
      }),
      runTestEngineer,
      writeOutputFile,
      isInteractive: false,
      log: vi.fn(),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--all",
      "--write",
      "--provider",
      "ollama"
    ]);

    expect(runTestEngineer).toHaveBeenCalledWith(
      expect.objectContaining({
        outputTestPath: "tests/covered.generated.test.ts"
      })
    );
    expect(writeOutputFile).toHaveBeenCalledWith(
      resolve("/repo", "tests/covered.generated.test.ts"),
      expect.any(String)
    );

    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--all",
      "--write",
      "--force",
      "--provider",
      "ollama"
    ]);

    expect(writeOutputFile).toHaveBeenLastCalledWith(
      resolve("/repo", "tests/covered.test.ts"),
      expect.any(String)
    );
  });

  it("supports --all --gaps-only with zero AI calls and validates target modes", async () => {
    expect(() => resolveTestTargetMode({})).toThrow("Specify a test target");
    expect(() => resolveTestTargetMode({ file: "a.ts", diff: true })).toThrow(
      "Use only one target flag"
    );

    const logs: string[] = [];
    const resolveProvider = vi.fn();
    const runTestEngineer = vi.fn();

    const program = createCliProgram({
      scanRepo: async () => ({
        rootPath: "/repo",
        files: [
          { path: "src/covered.ts", content: "export function ok() { return 1; }" },
          {
            path: "src/uncovered.ts",
            content:
              "export function missingA() { return 1; }\nexport function missingB() { return 2; }"
          },
          {
            path: "tests/covered.test.ts",
            content: 'import { ok } from "../src/covered.js";\nit("ok", () => expect(ok()).toBe(1));'
          }
        ]
      }),
      resolveProvider,
      runTestEngineer,
      log: (msg) => logs.push(msg),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync(["node", "carrot", "test", "--all", "--gaps-only"]);

    expect(resolveProvider).not.toHaveBeenCalled();
    expect(runTestEngineer).not.toHaveBeenCalled();
    expect(logs.some((l) => l.includes("With Gaps  : 1 file(s)"))).toBe(true);
    expect(
      logs.some((l) =>
        l.includes("src/uncovered.ts (2/2 untested): missingA, missingB")
      )
    ).toBe(true);
  });

  it("supports --diff and --all --limit N generation and rejects invalid flag combinations", async () => {
    const runTestEngineer = vi.fn().mockImplementation(async (opts) => ({
      targetFile: opts.targetFile.path,
      outputTestPath: `tests/${opts.targetFile.path.replace(/^src\//, "").replace(/\.ts$/, ".test.ts")}`,
      testCode: 'import { it, expect } from "vitest";\nit("ok", () => expect(1).toBe(1));\n',
      coveredSymbols: [],
      gaps: {
        targetFile: opts.targetFile.path,
        exportedSymbols: [],
        testedSymbols: [],
        untestedSymbols: [],
        relatedTestFiles: []
      },
      executed: false,
      attempts: 0,
      provider: "ollama",
      model: "qwen2.5-coder:3b",
      durationMs: 10
    }));

    const scanRepo = vi.fn().mockResolvedValue({
      rootPath: "/repo",
      files: [
        { path: "src/one.ts", content: "export function one() { return 1; }" },
        { path: "src/two.ts", content: "export function two() { return 2; }" }
      ]
    });

    const program = createCliProgram({
      scanRepo,
      collectChanges: async () => ({
        stagedDiff: "",
        unstagedDiff: "diff --git a/src/two.ts b/src/two.ts\n+++ b/src/two.ts\n+export function two() { return 2; }",
        untrackedFiles: []
      }),
      resolveProvider: async () => ({
        name: "ollama",
        checkAvailability: vi.fn(),
        selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
        complete: vi.fn()
      }),
      runTestEngineer,
      writeOutputFile: vi.fn(),
      log: vi.fn(),
      error: vi.fn(),
      setExitCode: vi.fn()
    });

    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--diff",
      "--provider",
      "ollama",
      "--write"
    ]);
    expect(runTestEngineer).toHaveBeenCalledTimes(1);
    expect(runTestEngineer).toHaveBeenCalledWith(
      expect.objectContaining({
        targetFile: expect.objectContaining({ path: "src/two.ts" })
      })
    );

    runTestEngineer.mockClear();
    await program.parseAsync([
      "node",
      "carrot",
      "test",
      "--all",
      "--limit",
      "1",
      "--provider",
      "ollama"
    ]);
    expect(runTestEngineer).toHaveBeenCalledTimes(1);

    // --limit all processes all candidate files and continues if one fails
    runTestEngineer.mockReset();
    runTestEngineer
      .mockRejectedValueOnce(new Error("Rate limit on first file"))
      .mockResolvedValueOnce({
        targetFile: "src/two.ts",
        outputTestPath: "tests/two.test.ts",
        testCode: 'import { it, expect } from "vitest";\nit("ok", () => expect(1).toBe(1));\n',
        coveredSymbols: ["two"],
        gaps: {
          targetFile: "src/two.ts",
          exportedSymbols: [],
          testedSymbols: [],
          untestedSymbols: [],
          relatedTestFiles: []
        },
        executed: false,
        attempts: 0,
        provider: "ollama",
        model: "qwen2.5-coder:3b",
        durationMs: 10
      });

    const partialLogs: string[] = [];
    const partialErrors: string[] = [];
    let partialExit = 0;
    const partialProgram = createCliProgram({
      scanRepo,
      resolveProvider: async () => ({
        name: "ollama",
        checkAvailability: vi.fn(),
        selectModel: vi.fn().mockResolvedValue("qwen2.5-coder:3b"),
        complete: vi.fn()
      }),
      runTestEngineer,
      writeOutputFile: vi.fn(),
      log: (m) => partialLogs.push(m),
      error: (m) => partialErrors.push(m),
      setExitCode: (c) => {
        partialExit = c;
      }
    });

    await partialProgram.parseAsync([
      "node",
      "carrot",
      "test",
      "--all",
      "--limit",
      "all",
      "--provider",
      "ollama",
      "--write"
    ]);
    expect(runTestEngineer).toHaveBeenCalledTimes(2);
    expect(partialExit).toBe(1);
    expect(partialErrors[0]).toContain("Rate limit on first file");
    expect(partialLogs.some((l) => l.includes("src/two.ts"))).toBe(true);

    const errors: string[] = [];
    let exitCode = 0;
    const errProgram = createCliProgram({
      log: vi.fn(),
      error: (m) => errors.push(m),
      setExitCode: (c) => {
        exitCode = c;
      }
    });
    await errProgram.parseAsync([
      "node",
      "carrot",
      "test",
      "--all",
      "--out",
      "tests/single.test.ts"
    ]);
    expect(exitCode).toBe(1);
    expect(errors[0]).toContain("Cannot use --out with --diff or --all");
  });
});
