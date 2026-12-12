
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readUntrackedFiles } from "../../src/git/untracked-reader.js";

describe("readUntrackedFiles", () => {
  let repositoryPath: string;

  beforeAll(() => {
    repositoryPath = mkdtempSync(join(tmpdir(), "carrot-reader-"));
  });

  afterAll(() => {
    rmSync(repositoryPath, { recursive: true, force: true });
  });

  it("reads a valid TypeScript file", async () => {
    writeFileSync(
      join(repositoryPath, "example.ts"),
      "export const carrot = true;"
    );

    const result = await readUntrackedFiles(
      repositoryPath,
      ["example.ts"]
    );

    expect(result).toHaveLength(1);
    expect(result[0].path).toBe("example.ts");
    expect(result[0].content).toContain("carrot");
  });

  it("ignores unsupported file extensions", async () => {
    writeFileSync(
      join(repositoryPath, "image.png"),
      "not really an image"
    );

    const result = await readUntrackedFiles(
      repositoryPath,
      ["image.png"]
    );

    expect(result).toHaveLength(0);
  });

  it("ignores files larger than 1 MB", async () => {
    writeFileSync(
      join(repositoryPath, "large.ts"),
      "a".repeat(1024 * 1024 + 1)
    );

    const result = await readUntrackedFiles(
      repositoryPath,
      ["large.ts"]
    );

    expect(result).toHaveLength(0);
  });

  it("ignores binary files", async () => {
    writeFileSync(
      join(repositoryPath, "binary.ts"),
      Buffer.from([0, 1, 2, 3])
    );

    const result = await readUntrackedFiles(
      repositoryPath,
      ["binary.ts"]
    );

    expect(result).toHaveLength(0);
  });

  it("ignores paths outside the repository", async () => {
    const result = await readUntrackedFiles(
      repositoryPath,
      ["../outside.ts"]
    );

    expect(result).toHaveLength(0);
  });
});
