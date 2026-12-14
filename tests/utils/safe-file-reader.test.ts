import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isAllowedFile,
  isInsideDirectory,
  readSafeSourceFile
} from "../../src/utils/safe-file-reader.js";

describe("isAllowedFile", () => {
  it("allows valid source files", () => {
    expect(isAllowedFile("src/index.ts")).toBe(true);
    expect(isAllowedFile("script.py")).toBe(true);
  });

  it("rejects ignored lockfiles and suffixes", () => {
    expect(isAllowedFile("package-lock.json")).toBe(false);
    expect(isAllowedFile("main.min.js")).toBe(false);
  });

  it("rejects unsupported extensions", () => {
    expect(isAllowedFile("image.png")).toBe(false);
    expect(isAllowedFile("binary.exe")).toBe(false);
  });
});

describe("isInsideDirectory", () => {
  it("returns true for paths strictly inside the directory", () => {
    expect(isInsideDirectory("/app", "/app/src/index.ts")).toBe(true);
  });

  it("returns false for paths outside or traversing up", () => {
    expect(isInsideDirectory("/app", "/etc/passwd")).toBe(false);
    expect(isInsideDirectory("/app", "/app/../etc/passwd")).toBe(false);
    expect(isInsideDirectory("/app", "/app")).toBe(false);
  });
});

describe("readSafeSourceFile", () => {
  it("reads a valid safe source file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "safe-reader-"));
    const filePath = "test.ts";
    writeFileSync(join(dir, filePath), "console.log('hello');");

    const result = await readSafeSourceFile(dir, filePath);
    expect(result).toEqual({
      path: filePath,
      content: "console.log('hello');"
    });
  });

  it("returns null for disallowed files or path traversal attempts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "safe-reader-"));
    const result1 = await readSafeSourceFile(dir, "../outside.ts");
    const result2 = await readSafeSourceFile(dir, "malicious.exe");

    expect(result1).toBeNull();
    expect(result2).toBeNull();
  });

  it("returns null for files exceeding size limits or containing binary zeros", async () => {
    const dir = mkdtempSync(join(tmpdir(), "safe-reader-"));
    const largeFilePath = "large.json";
    writeFileSync(join(dir, largeFilePath), "{}");

    const resultLarge = await readSafeSourceFile(dir, largeFilePath, { maxFileSizeBytes: 1 });
    expect(resultLarge).toBeNull();

    const binaryFilePath = "binary.ts";
    writeFileSync(join(dir, binaryFilePath), Buffer.from([0, 1, 2, 3]));
    const resultBinary = await readSafeSourceFile(dir, binaryFilePath);
    expect(resultBinary).toBeNull();
  });
});
