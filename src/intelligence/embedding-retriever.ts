import { fetchWithTimeout, validateHttpBaseUrl } from "../ai/http-utils.js";
import { LLMProviderError } from "../ai/llm-provider.js";
import { DEFAULT_OLLAMA_BASE_URL } from "../ai/ollama-client.js";
import type { CodeChunk } from "./chunker.js";

export const DEFAULT_EMBEDDING_MODEL = "nomic-embed-text";
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000;

export interface IndexedCodeChunk {
  chunk: CodeChunk;
  embedding: number[];
}

export interface RetrievedChunk {
  chunk: CodeChunk;
  score: number;
}

export interface RetrievalSearchOptions {
  topK?: number;
  excludeFiles?: Set<string>;
  minScore?: number;
}

export interface RetrievalEvalCase {
  query: string;
  expectedFiles: string[];
}

export interface RetrievalEvalReport {
  totalCases: number;
  topK: number;
  recallAtK: number;
  meanReciprocalRank: number;
  details: Array<{
    query: string;
    expectedFiles: string[];
    retrievedFiles: string[];
    hit: boolean;
    reciprocalRank: number;
  }>;
}

export interface EmbeddingRetrieverConfig {
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  batchSize?: number;
  fetchFn?: typeof fetch;
  embedFn?: (texts: string[]) => Promise<number[][]>;
}

/**
 * Computes cosine similarity between two numeric embedding vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function formatChunkForEmbedding(chunk: CodeChunk): string {
  const header = chunk.symbolName
    ? `File: ${chunk.file} | ${chunk.kind}: ${chunk.symbolName} (lines ${chunk.startLine}-${chunk.endLine})`
    : `File: ${chunk.file} | ${chunk.kind} (lines ${chunk.startLine}-${chunk.endLine})`;
  return `${header}\n${chunk.content}`;
}

export class EmbeddingRetriever {
  readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly fetchFn: typeof fetch;
  private readonly customEmbedFn?: (texts: string[]) => Promise<number[][]>;

  constructor(config: EmbeddingRetrieverConfig = {}) {
    this.baseUrl = validateHttpBaseUrl(
      config.baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
      "Ollama"
    );
    this.model = config.model ?? DEFAULT_EMBEDDING_MODEL;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;
    this.batchSize = config.batchSize ?? 16;
    this.fetchFn = config.fetchFn ?? fetch;
    this.customEmbedFn = config.embedFn;
  }

  /**
   * Checks whether the embedding model (e.g. `nomic-embed-text`) is installed in Ollama.
   */
  async isModelAvailable(): Promise<boolean> {
    if (this.customEmbedFn) {
      return true;
    }

    try {
      const response = await fetchWithTimeout({
        provider: "Ollama",
        baseUrl: this.baseUrl,
        path: "/api/tags",
        method: "GET",
        timeoutMs: 3_000,
        fetchFn: this.fetchFn
      });

      const data = (await response.json()) as {
        models?: Array<{ name?: string }>;
      };

      if (!Array.isArray(data.models)) {
        return false;
      }

      const targetBase = this.model.split(":")[0];
      return data.models.some((m) => {
        const name = m.name ?? "";
        return name === this.model || name === `${targetBase}:latest` || name.startsWith(`${targetBase}:`);
      });
    } catch {
      return false;
    }
  }

  /**
   * Generates embedding vectors for a list of strings via Ollama `/api/embed`
   * (with fallback to legacy `/api/embeddings`).
   */
  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    if (this.customEmbedFn) {
      return this.customEmbedFn(texts);
    }

    try {
      const response = await fetchWithTimeout({
        provider: "Ollama",
        baseUrl: this.baseUrl,
        path: "/api/embed",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: this.model, input: texts }),
        timeoutMs: this.timeoutMs,
        fetchFn: this.fetchFn
      });

      const data = (await response.json()) as { embeddings?: number[][] };
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
        throw new LLMProviderError("Invalid response from Ollama /api/embed", {
          provider: "Ollama"
        });
      }
      return data.embeddings;
    } catch (error) {
      if (
        error instanceof LLMProviderError &&
        error.statusCode === 404
      ) {
        return this.embedLegacy(texts);
      }
      throw error;
    }
  }

  private async embedLegacy(texts: string[]): Promise<number[][]> {
    const vectors: number[][] = [];
    for (const prompt of texts) {
      const response = await fetchWithTimeout({
        provider: "Ollama",
        baseUrl: this.baseUrl,
        path: "/api/embeddings",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: this.model, prompt }),
        timeoutMs: this.timeoutMs,
        fetchFn: this.fetchFn
      });

      const data = (await response.json()) as { embedding?: number[] };
      if (!Array.isArray(data.embedding)) {
        throw new LLMProviderError("Invalid response from Ollama /api/embeddings", {
          provider: "Ollama"
        });
      }
      vectors.push(data.embedding);
    }
    return vectors;
  }

  /**
   * Indexes code chunks into embedding vectors in batches.
   */
  async indexChunks(chunks: CodeChunk[]): Promise<IndexedCodeChunk[]> {
    const indexed: IndexedCodeChunk[] = [];

    for (let i = 0; i < chunks.length; i += this.batchSize) {
      const batch = chunks.slice(i, i + this.batchSize);
      const inputs = batch.map(formatChunkForEmbedding);
      const embeddings = await this.embed(inputs);

      for (let j = 0; j < batch.length; j++) {
        indexed.push({
          chunk: batch[j],
          embedding: embeddings[j] ?? []
        });
      }
    }

    return indexed;
  }

  /**
   * Ranks indexed code chunks by cosine similarity against `query`.
   */
  async search(
    query: string,
    indexedChunks: IndexedCodeChunk[],
    options: RetrievalSearchOptions = {}
  ): Promise<RetrievedChunk[]> {
    if (!query.trim() || indexedChunks.length === 0) {
      return [];
    }

    const topK = options.topK ?? 5;
    const minScore = options.minScore ?? 0;
    const [queryVector] = await this.embed([query]);
    if (!queryVector) {
      return [];
    }

    const scored: RetrievedChunk[] = [];
    for (const item of indexedChunks) {
      if (options.excludeFiles?.has(item.chunk.file)) {
        continue;
      }
      const score = cosineSimilarity(queryVector, item.embedding);
      if (score >= minScore) {
        scored.push({ chunk: item.chunk, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  /**
   * Evaluates retrieval quality (Recall@K and Mean Reciprocal Rank) on benchmark cases.
   */
  async evaluateRetrievalQuality(
    cases: RetrievalEvalCase[],
    indexedChunks: IndexedCodeChunk[],
    topK = 5
  ): Promise<RetrievalEvalReport> {
    if (cases.length === 0) {
      return {
        totalCases: 0,
        topK,
        recallAtK: 0,
        meanReciprocalRank: 0,
        details: []
      };
    }

    let hits = 0;
    let rrSum = 0;
    const details: RetrievalEvalReport["details"] = [];

    for (const testCase of cases) {
      const results = await this.search(testCase.query, indexedChunks, { topK });
      const retrievedFiles = Array.from(
        new Set(results.map((r) => r.chunk.file))
      );
      const expectedSet = new Set(testCase.expectedFiles);

      let firstHitRank = 0;
      for (let idx = 0; idx < retrievedFiles.length; idx++) {
        if (expectedSet.has(retrievedFiles[idx])) {
          firstHitRank = idx + 1;
          break;
        }
      }

      const hit = firstHitRank > 0;
      const reciprocalRank = hit ? 1 / firstHitRank : 0;
      if (hit) {
        hits++;
      }
      rrSum += reciprocalRank;

      details.push({
        query: testCase.query,
        expectedFiles: testCase.expectedFiles,
        retrievedFiles,
        hit,
        reciprocalRank
      });
    }

    return {
      totalCases: cases.length,
      topK,
      recallAtK: hits / cases.length,
      meanReciprocalRank: rrSum / cases.length,
      details
    };
  }
}
