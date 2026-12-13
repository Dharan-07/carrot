import { describe, it, expect, vi } from "vitest";
import { LLMProviderError } from "../../src/ai/llm-provider.js";
import {
  OllamaClient,
  OllamaError,
  estimateTokenCount,
  fitTextToContext
} from "../../src/ai/ollama-client.js";

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function createStreamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });

  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson" }
  });
}

describe("context helpers", () => {
  it("estimates token counts from character length", () => {
    expect(estimateTokenCount("")).toBe(0);
    expect(estimateTokenCount("const x = 1;")).toBe(3);
  });

  it("keeps text untouched when within context budget", () => {
    const result = fitTextToContext("hello world", 4096, 1024);
    expect(result).toEqual({
      text: "hello world",
      truncated: false,
      estimatedTokens: 3
    });
  });

  it("truncates text with a marker when exceeding context budget", () => {
    const longText = "a".repeat(10_000);
    const result = fitTextToContext(longText, 2048, 1024);

    expect(result.truncated).toBe(true);
    expect(result.text).toContain("...[truncated to fit context window]...");
    expect(result.text.length).toBeLessThanOrEqual(1024 * 4);
  });

  it("throws on non-positive numCtx", () => {
    expect(() => fitTextToContext("abc", 0)).toThrow(LLMProviderError);
  });
});

describe("OllamaClient", () => {
  describe("checkAvailability", () => {
    it("returns available=true with installed models", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createJsonResponse({
          models: [{ name: "qwen2.5-coder:7b" }, { name: "qwen2.5-coder:3b" }]
        })
      );

      const client = new OllamaClient({ fetchFn });
      const status = await client.checkAvailability();

      expect(status.available).toBe(true);
      expect(status.models).toHaveLength(2);
      expect(fetchFn).toHaveBeenCalledWith(
        "http://127.0.0.1:11434/api/tags",
        expect.objectContaining({ method: "GET" })
      );
    });

    it("returns available=false without throwing when Ollama is unreachable", async () => {
      const fetchFn = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));

      const client = new OllamaClient({ fetchFn });
      const status = await client.checkAvailability();

      expect(status.available).toBe(false);
      expect(status.models).toEqual([]);
      expect(status.error).toContain("ECONNREFUSED");
    });
  });

  describe("selectModel", () => {
    it("prefers qwen2.5-coder:3b when both 3b and 7b are installed to fit 4 GB VRAM", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createJsonResponse({
          models: [{ name: "qwen2.5-coder:7b" }, { name: "qwen2.5-coder:3b" }]
        })
      );

      const client = new OllamaClient({ fetchFn });
      await expect(client.selectModel()).resolves.toBe("qwen2.5-coder:3b");
    });

    it("falls back to qwen2.5-coder:7b when 3b is not installed", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createJsonResponse({
          models: [{ name: "llama3.2:1b" }, { name: "qwen2.5-coder:7b" }]
        })
      );

      const client = new OllamaClient({ fetchFn });
      await expect(client.selectModel()).resolves.toBe("qwen2.5-coder:7b");
    });

    it("matches :latest when tag is omitted and throws if requested model is missing", async () => {
      const fetchFn = vi.fn().mockImplementation(async () =>
        createJsonResponse({
          models: [{ name: "codellama:latest" }]
        })
      );

      const client = new OllamaClient({ fetchFn });
      await expect(client.selectModel("codellama")).resolves.toBe(
        "codellama:latest"
      );
      await expect(client.selectModel("qwen2.5-coder:7b")).rejects.toThrow(
        'Requested model "qwen2.5-coder:7b" is not installed'
      );
    });

    it("throws when no models are installed", async () => {
      const fetchFn = vi.fn().mockResolvedValue(createJsonResponse({ models: [] }));
      const client = new OllamaClient({ fetchFn });

      await expect(client.selectModel()).rejects.toThrow(
        "No Ollama models are installed"
      );
    });
  });

  describe("generate", () => {
    it("sends prompt with num_ctx and returns parsed response", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createJsonResponse({
          model: "qwen2.5-coder:3b",
          response: '{"issues":[]}',
          done: true,
          total_duration: 250_000_000,
          eval_count: 12,
          prompt_eval_count: 40
        })
      );

      const client = new OllamaClient({ fetchFn, defaultNumCtx: 4096 });
      const res = await client.generate({
        model: "qwen2.5-coder:3b",
        prompt: "Review this code",
        system: "Be concise",
        format: "json",
        temperature: 0.1
      });

      expect(res).toEqual({
        model: "qwen2.5-coder:3b",
        content: '{"issues":[]}',
        done: true,
        totalDurationMs: 250,
        evalCount: 12,
        promptEvalCount: 40
      });

      const [, init] = fetchFn.mock.calls[0];
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "qwen2.5-coder:3b",
        prompt: "Review this code",
        system: "Be concise",
        format: "json",
        stream: false,
        options: {
          num_ctx: 4096,
          temperature: 0.1
        }
      });
    });

    it("streams NDJSON tokens across split chunks", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createStreamResponse([
          '{"model":"qwen2.5-coder:7b","response":"Hello","done":false}\n{"model":',
          '"qwen2.5-coder:7b","response":" world","done":false}\n',
          '{"model":"qwen2.5-coder:7b","response":"!","done":true,"eval_count":3}\n'
        ])
      );

      const tokens: string[] = [];
      const client = new OllamaClient({ fetchFn });
      const res = await client.generate({
        model: "qwen2.5-coder:7b",
        prompt: "Hi",
        stream: true,
        onToken: (t) => tokens.push(t)
      });

      expect(tokens).toEqual(["Hello", " world", "!"]);
      expect(res.content).toBe("Hello world!");
      expect(res.evalCount).toBe(3);
      expect(res.done).toBe(true);
    });
  });

  describe("chat", () => {
    it("supports non-streaming and streaming /api/chat calls", async () => {
      const fetchFn = vi
        .fn()
        .mockResolvedValueOnce(
          createJsonResponse({
            model: "qwen2.5-coder:7b",
            message: { role: "assistant", content: "Looks good" },
            done: true
          })
        )
        .mockResolvedValueOnce(
          createStreamResponse([
            '{"model":"qwen2.5-coder:7b","message":{"content":"Part 1"},"done":false}\n',
            '{"model":"qwen2.5-coder:7b","message":{"content":" Part 2"},"done":true}\n'
          ])
        );

      const client = new OllamaClient({ fetchFn });

      const syncRes = await client.chat({
        model: "qwen2.5-coder:7b",
        messages: [{ role: "user", content: "Check this" }]
      });
      expect(syncRes.content).toBe("Looks good");

      const streamedTokens: string[] = [];
      const streamRes = await client.chat({
        model: "qwen2.5-coder:7b",
        messages: [{ role: "user", content: "Check this" }],
        stream: true,
        onToken: (t) => streamedTokens.push(t)
      });
      expect(streamedTokens).toEqual(["Part 1", " Part 2"]);
      expect(streamRes.content).toBe("Part 1 Part 2");
    });
  });

  describe("error and timeout handling", () => {
    it("throws OllamaError with statusCode on non-OK HTTP response", async () => {
      const fetchFn = vi
        .fn()
        .mockResolvedValue(new Response("model not found", { status: 404 }));

      const client = new OllamaClient({ fetchFn });
      await expect(
        client.generate({ model: "missing", prompt: "test" })
      ).rejects.toMatchObject({
        name: "OllamaError",
        statusCode: 404
      });
    });

    it("throws OllamaError on stream error payload", async () => {
      const fetchFn = vi
        .fn()
        .mockResolvedValue(
          createStreamResponse(['{"error":"out of memory"}\n'])
        );

      const client = new OllamaClient({ fetchFn });
      await expect(
        client.generate({ model: "qwen2.5-coder:7b", prompt: "test", stream: true })
      ).rejects.toThrow("Ollama inference error: out of memory");
    });

    it("throws timeout OllamaError when request exceeds timeoutMs", async () => {
      const fetchFn = vi.fn().mockImplementation(
        (_url, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          })
      );

      const client = new OllamaClient({ fetchFn });
      await expect(
        client.generate({
          model: "qwen2.5-coder:7b",
          prompt: "slow",
          timeoutMs: 15
        })
      ).rejects.toThrow("Ollama request timed out after 15ms");
    });
  });
});
