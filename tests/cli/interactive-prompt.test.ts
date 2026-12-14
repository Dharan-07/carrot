import { describe, it, expect } from "vitest";
import { inferProviderFromModel, selectMenuOption } from "../../src/cli/interactive-prompt.js";

describe("inferProviderFromModel", () => {
  it("returns undefined when model is undefined or empty", () => {
    expect(inferProviderFromModel(undefined, true)).toBeUndefined();
    expect(inferProviderFromModel("   ", true)).toBeUndefined();
  });

  it("infers ollama when model contains colon but no slash", () => {
    expect(inferProviderFromModel("llama3:latest", false)).toBe("ollama");
  });

  it("infers api when hasApiCredentials is true and model matches API pattern", () => {
    expect(inferProviderFromModel("gpt-4o", true)).toBe("api");
    expect(inferProviderFromModel("anthropic/claude-3-5-sonnet", true)).toBe("api");
  });

  it("returns undefined when model does not match patterns", () => {
    expect(inferProviderFromModel("custom-model", false)).toBeUndefined();
  });
});

describe("selectMenuOption", () => {
  it("throws when choices array is empty", async () => {
    await expect(selectMenuOption("Title", [])).rejects.toThrow(
      "Menu choices cannot be empty."
    );
  });

  it("throws when process.stdin is not a TTY", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", {
      value: false,
      configurable: true,
    });

    try {
      await expect(selectMenuOption("Title", ["Choice 1"])).rejects.toThrow(
        "Interactive arrow-key selection requires a TTY terminal."
      );
    } finally {
      Object.defineProperty(process.stdin, "isTTY", {
        value: originalIsTTY,
        configurable: true,
      });
    }
  });
});
