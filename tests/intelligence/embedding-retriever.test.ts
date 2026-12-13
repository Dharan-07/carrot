import { describe, it, expect, vi } from "vitest";
import type { CodeChunk } from "../../src/intelligence/chunker.js";
import {
  EmbeddingRetriever,
  cosineSimilarity
} from "../../src/intelligence/embedding-retriever.js";

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

// Simple deterministic bag-of-keywords embedding for testing semantic retrieval quality
function keywordVector(text: string): number[] {
  const lower = text.toLowerCase();
  return [
    lower.includes("auth") || lower.includes("token") || lower.includes("jwt") ? 1 : 0,
    lower.includes("sql") || lower.includes("query") || lower.includes("database") ? 1 : 0,
    lower.includes("cache") || lower.includes("redis") || lower.includes("ttl") ? 1 : 0,
    lower.includes("parse") || lower.includes("ast") || lower.includes("symbol") ? 1 : 0
  ];
}

describe("EmbeddingRetriever", () => {
  it("computes cosine similarity accurately", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([], [])).toBe(0);
  });

  it("calls Ollama /api/embed and falls back to /api/embeddings on 404", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
      .mockResolvedValueOnce(createJsonResponse({ embedding: [0.5, 0.5] }));

    const retriever = new EmbeddingRetriever({ fetchFn });
    const vectors = await retriever.embed(["hello"]);

    expect(vectors).toEqual([[0.5, 0.5]]);
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:11434/api/embed",
      expect.objectContaining({ method: "POST" })
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:11434/api/embeddings",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("indexes code chunks, searches by cosine similarity, and evaluates Recall@K and MRR", async () => {
    const chunks: CodeChunk[] = [
      {
        id: "src/auth.ts:1-5",
        file: "src/auth.ts",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbolName: "verifyJwtToken",
        content: "export function verifyJwtToken(token: string) { return auth(token); }",
        tokenEstimate: 18
      },
      {
        id: "src/db.ts:1-5",
        file: "src/db.ts",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbolName: "runSqlQuery",
        content: "export function runSqlQuery(sql: string) { return database.query(sql); }",
        tokenEstimate: 20
      },
      {
        id: "src/cache.ts:1-5",
        file: "src/cache.ts",
        startLine: 1,
        endLine: 5,
        kind: "function",
        symbolName: "setCacheTtl",
        content: "export function setCacheTtl(key: string) { return redis.set(key); }",
        tokenEstimate: 18
      }
    ];

    const retriever = new EmbeddingRetriever({
      embedFn: async (texts) => texts.map(keywordVector)
    });

    const indexed = await retriever.indexChunks(chunks);
    const hits = await retriever.search("jwt authentication token", indexed, {
      topK: 2
    });

    expect(hits[0].chunk.file).toBe("src/auth.ts");
    expect(hits[0].score).toBeCloseTo(1);

    const evalReport = await retriever.evaluateRetrievalQuality(
      [
        { query: "jwt auth token verification", expectedFiles: ["src/auth.ts"] },
        { query: "sql database query", expectedFiles: ["src/db.ts"] },
        { query: "redis cache ttl", expectedFiles: ["src/cache.ts"] }
      ],
      indexed,
      2
    );

    expect(evalReport.recallAtK).toBe(1);
    expect(evalReport.meanReciprocalRank).toBe(1);
  });
});
