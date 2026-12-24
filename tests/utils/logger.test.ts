import { describe, it, expect } from "vitest";
import { resolveLogLevel } from "../../src/utils/logger.js";

describe("resolveLogLevel", () => {
  it("returns 'silent' for invalid input", () => {
    expect(resolveLogLevel("invalid")).toBe("warn");
  });

  it("returns 'error' for 'ERROR'", () => {
    expect(resolveLogLevel("ERROR")).toBe("error");
  });

  it("returns 'debug' for 'DEBUG'", () => {
    expect(resolveLogLevel("DEBUG")).toBe("debug");
  });

  it("uses environment variable if provided", () => {
    const env = { CARROT_LOG_LEVEL: "info" };
    expect(resolveLogLevel(undefined, env)).toBe("info");
  });
});
