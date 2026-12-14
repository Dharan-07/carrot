import { describe, it, expect } from "vitest";
import {
  addLineNumbers,
  buildReviewMessages,
  REVIEW_SYSTEM_PROMPT
} from "../../../src/ai/prompts/review-prompt.js";
import type { ReviewBatch } from "../../../src/ai/prompts/review-prompt.js";

describe("review-prompt specific symbols", () => {
  describe("addLineNumbers", () => {
    it("adds 1-based line numbers to multiline content", () => {
      const content = "line one\nline two\nline three";
      const result = addLineNumbers(content);
      expect(result).toBe("1: line one\n2: line two\n3: line three");
    });

    it("handles CRLF newlines correctly", () => {
      const content = "first\r\nsecond";
      const result = addLineNumbers(content);
      expect(result).toBe("1: first\n2: second");
    });
  });

  describe("buildReviewMessages", () => {
    it("builds standard system and user messages without context prompt", () => {
      const batch: ReviewBatch = {
        userPrompt: "Review this code",
        validFiles: ["src/index.ts"],
        truncated: false
      };

      const messages = buildReviewMessages(batch);
      expect(messages).toEqual([
        { role: "system", content: REVIEW_SYSTEM_PROMPT },
        { role: "user", content: "Review this code" }
      ]);
    });

    it("appends codebase context when provided and trimmed", () => {
      const batch: ReviewBatch = {
        userPrompt: "Review this code",
        validFiles: ["src/index.ts"],
        truncated: false
      };

      const context = "Some background architecture info";
      const messages = buildReviewMessages(batch, context);

      expect(messages).toEqual([
        { role: "system", content: REVIEW_SYSTEM_PROMPT },
        {
          role: "user",
          content:
            "Review this code\n\n=== CODEBASE CONTEXT (FOR REFERENCE ONLY) ===\nSome background architecture info"
        }
      ]);
    });
  });
});
