import { describe, it, expect, vi } from "vitest";
import { LLMProviderError } from "../../src/ai/llm-provider.js";
import {
  createLLMProvider,
  resolveLLMProvider
} from "../../src/ai/provider-factory.js";

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("provider-factory", () => {
  describe("createLLMProvider", () => {
    it("creates ollama or openai-compatible provider explicitly or from env", () => {
      const ollama = createLLMProvider({
        provider: "ollama",
        env: {}
      });
      expect(ollama.name).toBe("ollama");

      const openai = createLLMProvider({
        env: { CARROT_PROVIDER: "openai", OPENAI_API_KEY: "sk-123" }
      });
      expect(openai.name).toBe("openai-compatible");
    });

    it("throws when called synchronously with auto or invalid provider", () => {
      expect(() => createLLMProvider({ provider: "auto", env: {} })).toThrow(
        'Provider mode "auto" requires async resolution'
      );
      expect(() =>
        createLLMProvider({
          env: { CARROT_PROVIDER: "unknown" }
        })
      ).toThrow('Unsupported AI provider "unknown"');
    });
  });

  describe("resolveLLMProvider", () => {
    it("prefers local Ollama in auto mode when available with installed models", async () => {
      const fetchFn = vi
        .fn()
        .mockResolvedValueOnce(
          createJsonResponse({
            models: [{ name: "qwen2.5-coder:3b" }]
          })
        )
        .mockResolvedValueOnce(
          createJsonResponse({
            models: [{ name: "qwen2.5-coder:3b" }]
          })
        )
        .mockResolvedValueOnce(
          createJsonResponse({
            model: "qwen2.5-coder:3b",
            message: { role: "assistant", content: "Local OK" },
            done: true
          })
        );

      const provider = await resolveLLMProvider({
        env: { OPENAI_API_KEY: "sk-fallback" },
        fetchFn
      });

      expect(provider.name).toBe("ollama");

      const res = await provider.complete({
        messages: [{ role: "user", content: "Review" }]
      });
      expect(res.provider).toBe("ollama");
      expect(res.content).toBe("Local OK");
    });

    it("falls back dynamically to third-party API when Ollama is unreachable", async () => {
      const fetchFn = vi
        .fn()
        // Ollama /api/tags fails
        .mockRejectedValueOnce(new Error("ECONNREFUSED"))
        // OpenAI-compatible /chat/completions succeeds
        .mockResolvedValueOnce(
          createJsonResponse({
            model: "gpt-4o-mini",
            choices: [{ message: { content: "Cloud OK" } }]
          })
        );

      const provider = await resolveLLMProvider({
        env: { CARROT_API_KEY: "sk-cloud-123" },
        fetchFn
      });

      expect(provider.name).toBe("openai-compatible");

      const res = await provider.complete({
        messages: [{ role: "user", content: "Review" }]
      });
      expect(res.provider).toBe("openai-compatible");
      expect(res.content).toBe("Cloud OK");
    });

    it("falls back to third-party API when Ollama is running with zero models", async () => {
      const fetchFn = vi
        .fn()
        .mockResolvedValueOnce(createJsonResponse({ models: [] }));

      const provider = await resolveLLMProvider({
        env: { OPENAI_API_KEY: "sk-cloud-456" },
        fetchFn
      });

      expect(provider.name).toBe("openai-compatible");
    });

    it("throws descriptive LLMProviderError when neither Ollama nor API key is ready", async () => {
      const fetchFn = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));

      await expect(
        resolveLLMProvider({ env: {}, fetchFn })
      ).rejects.toMatchObject({
        name: "LLMProviderError",
        message: expect.stringContaining("No AI provider is ready")
      });
    });
  });
});
