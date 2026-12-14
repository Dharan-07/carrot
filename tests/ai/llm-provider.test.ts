import { describe, it, expect } from "vitest";
import {
  estimateTokenCount,
  fitTextToContext,
  LLMProviderError
} from "../../src/ai/llm-provider.js";

describe("llm-provider", () => {
  describe("estimateTokenCount", () => {
    it("returns 0 for empty or falsy strings", () => {
      expect(estimateTokenCount("")).toBe(0);
    });

    it("estimates tokens based on length (~4 chars per token)", () => {
      expect(estimateTokenCount("abcd")).toBe(1);
      expect(estimateTokenCount("abcdefgh")).toBe(2);
      expect(estimateTokenCount("abc")).toBe(1); // Math.ceil(3/4)
    });
  });

  describe("fitTextToContext", () => {
    it("throws LLMProviderError if maxContextTokens is invalid", () => {
      expect(() => fitTextToContext("hello", 0)).toThrow(LLMProviderError);
      expect(() => fitTextToContext("hello", -5)).toThrow(LLMProviderError);
      expect(() => fitTextToContext("hello", NaN)).toThrow(LLMProviderError);
    });

    it("returns text untruncated if it fits within budget", () => {
      const text = "short text";
      const result = fitTextToContext(text, 100, 10);
      expect(result.truncated).toBe(false);
      expect(result.text).toBe(text);
      expect(result.estimatedTokens).toBe(estimateTokenCount(text));
    });

    it("truncates text and appends marker if it exceeds budget", () => {
      const text = "A".repeat(1000);
      // maxContextTokens = 50, reserveTokens = 10 -> budget = 40 tokens -> 160 chars
      const result = fitTextToContext(text, 50, 10);
      expect(result.truncated).toBe(true);
      expect(result.text).toContain("...[truncated to fit context window]...");
      expect(result.estimatedTokens).toBe(estimateTokenCount(result.text));
    });
  });
});
