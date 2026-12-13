import { describe, it, expect, vi } from "vitest";
import { fetchWithTimeout } from "../../src/ai/http-utils.js";
import { LLMProviderError } from "../../src/ai/llm-provider.js";
import { OpenAICompatibleClient } from "../../src/ai/openai-compatible-client.js";

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function createSseResponse(chunks: string[]): Response {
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
    headers: { "Content-Type": "text/event-stream" }
  });
}

describe("OpenAICompatibleClient", () => {
  describe("checkAvailability", () => {
    it("returns available=false immediately when cloud endpoint lacks an API key", async () => {
      const fetchFn = vi.fn();
      const client = new OpenAICompatibleClient({ fetchFn });

      const status = await client.checkAvailability();

      expect(status.available).toBe(false);
      expect(status.error).toContain("Missing API key");
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it("queries /models with Bearer auth and lists model IDs", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createJsonResponse({
          data: [{ id: "gpt-4o-mini" }, { id: "gpt-4o" }]
        })
      );

      const client = new OpenAICompatibleClient({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-123",
        fetchFn
      });

      const status = await client.checkAvailability();

      expect(status).toEqual({
        available: true,
        provider: "openai",
        models: ["gpt-4o-mini", "gpt-4o"]
      });
      expect(fetchFn).toHaveBeenCalledWith(
        "https://api.openai.com/v1/models",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            Authorization: "Bearer sk-test-123"
          })
        })
      );
    });

    it("allows localhost OpenAI-compatible servers without an API key", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createJsonResponse({
          data: [{ id: "local-qwen" }]
        })
      );

      const client = new OpenAICompatibleClient({
        baseUrl: "http://127.0.0.1:1234/v1",
        fetchFn
      });

      const status = await client.checkAvailability();

      expect(status.available).toBe(true);
      expect(status.models).toEqual(["local-qwen"]);
    });
  });

  describe("complete", () => {
    it("sends chat completion request with JSON response_format and returns parsed usage", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createJsonResponse({
          model: "gpt-4o-mini",
          choices: [{ message: { content: '{"findings":[]}' } }],
          usage: { prompt_tokens: 55, completion_tokens: 12 }
        })
      );

      const client = new OpenAICompatibleClient({
        apiKey: "sk-test",
        fetchFn
      });

      const res = await client.complete({
        messages: [{ role: "user", content: "Review code" }],
        format: "json",
        temperature: 0.2,
        maxOutputTokens: 512
      });

      expect(res.provider).toBe("openai");
      expect(res.model).toBe("gpt-4o-mini");
      expect(res.content).toBe('{"findings":[]}');
      expect(res.promptTokens).toBe(55);
      expect(res.completionTokens).toBe(12);

      const [, init] = fetchFn.mock.calls[0];
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Review code" }],
        stream: false,
        temperature: 0.2,
        max_tokens: 512,
        response_format: { type: "json_object" }
      });
    });

    it("streams SSE tokens across split chunks and handles [DONE]", async () => {
      const fetchFn = vi.fn().mockResolvedValue(
        createSseResponse([
          ": keep-alive\n\n",
          'data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"Bug"}}]}\n\n',
          'data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":" found"}}]}\n\ndata: ',
          '{"model":"gpt-4o-mini","choices":[{"delta":{}}],"usage":{"prompt_tokens":20,"completion_tokens":2}}\n\ndata: [DONE]\n\n'
        ])
      );

      const tokens: string[] = [];
      const client = new OpenAICompatibleClient({
        apiKey: "sk-test",
        fetchFn
      });

      const res = await client.complete({
        messages: [{ role: "user", content: "Check" }],
        stream: true,
        onToken: (t) => tokens.push(t)
      });

      expect(tokens).toEqual(["Bug", " found"]);
      expect(res.content).toBe("Bug found");
      expect(res.promptTokens).toBe(20);
      expect(res.completionTokens).toBe(2);
    });

    it("throws LLMProviderError when API key is missing or HTTP fails", async () => {
      const noKeyClient = new OpenAICompatibleClient({ fetchFn: vi.fn() });
      await expect(
        noKeyClient.complete({ messages: [{ role: "user", content: "hi" }] })
      ).rejects.toThrow("API key is required");

      const fetchFn = vi
        .fn()
        .mockResolvedValue(new Response("Unauthorized", { status: 401 }));
      const badKeyClient = new OpenAICompatibleClient({
        apiKey: "bad",
        fetchFn
      });

      await expect(
        badKeyClient.complete({ messages: [{ role: "user", content: "hi" }] })
      ).rejects.toBeInstanceOf(LLMProviderError);
    });

    it("retries automatically on transient 503 responses and succeeds", async () => {
      const fetchFn = vi
        .fn()
        .mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
        .mockResolvedValueOnce(createJsonResponse({ ok: true }));
      const sleepFn = vi.fn().mockResolvedValue(undefined);

      const response = await fetchWithTimeout({
        provider: "openai-compatible",
        baseUrl: "https://example.com",
        path: "/chat/completions",
        timeoutMs: 5000,
        fetchFn,
        sleepFn
      });

      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(sleepFn).toHaveBeenCalledWith(1000, undefined);
      expect(response.ok).toBe(true);
    });

    it("infers friendly provider labels (gemini, groq, openrouter, api) from baseUrl", () => {
      expect(
        new OpenAICompatibleClient({
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai"
        }).name
      ).toBe("gemini");
      expect(
        new OpenAICompatibleClient({ baseUrl: "https://api.groq.com/openai/v1" })
          .name
      ).toBe("groq");
      expect(
        new OpenAICompatibleClient({ baseUrl: "https://openrouter.ai/api/v1" })
          .name
      ).toBe("openrouter");
      expect(
        new OpenAICompatibleClient({ baseUrl: "https://custom.example.com/v1" })
          .name
      ).toBe("api");
    });
  });
});
