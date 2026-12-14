import { describe, it, expect } from "vitest";
import {
  resolveOutputFormat,
  resolveProviderOption,
  parsePositiveIntOption
} from "../../src/cli/index.js";

describe("resolveOutputFormat", () => {
  it("returns terminal by default or when specified", () => {
    expect(resolveOutputFormat(undefined)).toBe("terminal");
    expect(resolveOutputFormat("  TERMINAL  ")).toBe("terminal");
  });

  it("returns json when specified case-insensitively", () => {
    expect(resolveOutputFormat("json")).toBe("json");
    expect(resolveOutputFormat("  JSON ")).toBe("json");
  });

  it("throws on invalid format", () => {
    expect(() => resolveOutputFormat("xml")).toThrow(
      'Invalid output format "xml". Expected "terminal" or "json".'
    );
  });
});

describe("resolveProviderOption", () => {
  it("returns auto by default or when specified", () => {
    expect(resolveProviderOption(undefined)).toBe("auto");
    expect(resolveProviderOption("auto")).toBe("auto");
  });

  it("returns valid providers", () => {
    expect(resolveProviderOption("ollama")).toBe("ollama");
    expect(resolveProviderOption("openai")).toBe("openai");
    expect(resolveProviderOption("OPENAI-COMPATIBLE")).toBe("openai-compatible");
  });

  it("throws on invalid provider", () => {
    expect(() => resolveProviderOption("invalid-prov")).toThrow(
      'Invalid provider "invalid-prov". Expected one of: auto, ollama, api.'
    );
  });
});

describe("parsePositiveIntOption", () => {
  it("returns undefined for undefined input", () => {
    expect(parsePositiveIntOption(undefined, "--flag")).toBeUndefined();
  });

  it("parses valid positive integers", () => {
    expect(parsePositiveIntOption("42", "--flag")).toBe(42);
    expect(parsePositiveIntOption("  100 ", "--flag")).toBe(100);
  });

  it("throws when input is not a number", () => {
    expect(() => parsePositiveIntOption("abc", "--timeout")).toThrow(
      '--timeout must be a positive integer, got "abc".'
    );
  });

  it("throws when input is zero or negative", () => {
    expect(() => parsePositiveIntOption("0", "--num-ctx")).toThrow(
      '--num-ctx must be a positive integer, got "0".'
    );
    expect(() => parsePositiveIntOption("-5", "--num-ctx")).toThrow(
      '--num-ctx must be a positive integer, got "-5".'
    );
  });
});
