import { describe, it, expect } from "vitest";
import {
  buildDependencyGraph,
  getRelatedFiles,
  resolveRelativeImport
} from "../../src/intelligence/dependency-graph.js";

describe("dependency-graph", () => {
  it("resolves TypeScript ESM .js imports and directory index imports", () => {
    const known = new Set([
      "src/index.ts",
      "src/utils/hash.ts",
      "src/auth/index.ts"
    ]);

    expect(resolveRelativeImport("src/index.ts", "./utils/hash.js", known)).toBe(
      "src/utils/hash.ts"
    );
    expect(resolveRelativeImport("src/index.ts", "./auth", known)).toBe(
      "src/auth/index.ts"
    );
    expect(resolveRelativeImport("src/index.ts", "zod", known)).toBeNull();
  });

  it("builds bidirectional local imports, reverse callers, and external dependencies", () => {
    const files = [
      {
        path: "src/db.ts",
        content: 'import { z } from "zod";\nexport const dbSchema = z.string();'
      },
      {
        path: "src/user.ts",
        content:
          'import { dbSchema } from "./db.js";\nexport function loadUser() { return dbSchema; }'
      },
      {
        path: "src/api.ts",
        content:
          'import { loadUser } from "./user.js";\nexport function handler() { return loadUser(); }'
      }
    ];

    const graph = buildDependencyGraph(files);

    expect(graph.importsByFile.get("src/user.ts")).toEqual(["src/db.ts"]);
    expect(graph.importedByFile.get("src/db.ts")).toEqual(["src/user.ts"]);
    expect(graph.importedByFile.get("src/user.ts")).toEqual(["src/api.ts"]);
    expect(graph.externalDepsByFile.get("src/db.ts")).toEqual(["zod"]);

    expect(getRelatedFiles(graph, ["src/user.ts"], 1)).toEqual([
      { file: "src/api.ts", relation: "imported-by", distance: 1, via: "src/user.ts" },
      { file: "src/db.ts", relation: "imports", distance: 1, via: "src/user.ts" }
    ]);

    expect(getRelatedFiles(graph, ["src/db.ts"], 2)).toEqual([
      { file: "src/user.ts", relation: "imported-by", distance: 1, via: "src/db.ts" },
      { file: "src/api.ts", relation: "imported-by", distance: 2, via: "src/user.ts" }
    ]);
  });
});
