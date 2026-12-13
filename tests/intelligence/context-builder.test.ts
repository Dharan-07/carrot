import { describe, it, expect } from "vitest";
import { buildReviewContext } from "../../src/intelligence/context-builder.js";
import { EmbeddingRetriever } from "../../src/intelligence/embedding-retriever.js";

describe("buildReviewContext", () => {
  it("builds AST summaries, dependency relationships, and semantic chunks within token budget", async () => {
    const repoFiles = [
      {
        path: "src/auth.ts",
        content:
          'import { findUser } from "./db.js";\nexport function login(name: string) {\n  return findUser(name);\n}'
      },
      {
        path: "src/db.ts",
        content:
          "export function findUser(name: string) {\n  return { name };\n}"
      },
      {
        path: "src/routes.ts",
        content:
          'import { login } from "./auth.js";\nexport function postLogin(req: { name: string }) {\n  return login(req.name);\n}'
      },
      {
        path: "src/logger.ts",
        content: "export function auditSecurityEvent(msg: string) {\n  console.log(msg);\n}"
      }
    ];

    const retriever = new EmbeddingRetriever({
      embedFn: async (texts) =>
        texts.map((t) => [
          t.toLowerCase().includes("audit") ? 1 : 0,
          t.toLowerCase().includes("database") ? 1 : 0
        ])
    });

    const built = await buildReviewContext({
      targetFiles: ["src/auth.ts"],
      repositoryFiles: repoFiles,
      queryText: "audit security log",
      useEmbeddings: true,
      retriever,
      topKChunks: 2
    });

    expect(built.usedEmbeddings).toBe(true);
    expect(built.targetAnalyses).toHaveLength(1);
    expect(built.relatedFiles.map((r) => r.file)).toEqual([
      "src/db.ts",
      "src/routes.ts"
    ]);
    expect(built.retrievedChunks.some((c) => c.chunk.file === "src/logger.ts")).toBe(true);
    expect(built.contextPrompt).toContain("### Target File AST Structure");
    expect(built.contextPrompt).toContain("### Related Repository Files");
    expect(built.contextPrompt).toContain("### Relevant Code Snippets");
  });
});
