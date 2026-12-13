export class LLMProviderError extends Error {
  readonly provider: string;
  readonly statusCode?: number;

  constructor(
    message: string,
    options: { provider: string; cause?: unknown; statusCode?: number }
  ) {
    super(message, { cause: options.cause });
    this.name = "LLMProviderError";
    this.provider = options.provider;
    this.statusCode = options.statusCode;
  }
}

export type LLMProviderType = "ollama" | "openai-compatible";

export interface LLMMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMCompletionRequest {
  model?: string;
  messages: LLMMessage[];
  format?: "json" | Record<string, unknown>;
  stream?: boolean;
  onToken?: (token: string) => void;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LLMCompletionResponse {
  provider: string;
  model: string;
  content: string;
  done: boolean;
  totalDurationMs?: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface LLMProviderAvailability {
  available: boolean;
  provider: string;
  models: string[];
  error?: string;
}

export interface LLMProvider {
  readonly name: string;
  checkAvailability(timeoutMs?: number): Promise<LLMProviderAvailability>;
  selectModel(preferred?: string): Promise<string>;
  complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse>;
}

export interface ContextFitResult {
  text: string;
  truncated: boolean;
  estimatedTokens: number;
}

/**
 * Rough token count estimate (~4 characters per token for code/English text).
 */
export function estimateTokenCount(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

/**
 * Ensures prompt text fits within `maxContextTokens` minus `reserveTokens`.
 */
export function fitTextToContext(
  text: string,
  maxContextTokens: number,
  reserveTokens = 1024
): ContextFitResult {
  if (!Number.isInteger(maxContextTokens) || maxContextTokens <= 0) {
    throw new LLMProviderError(
      `numCtx must be a positive integer, got ${maxContextTokens}`,
      { provider: "context" }
    );
  }

  const budgetTokens = Math.max(1, maxContextTokens - Math.max(0, reserveTokens));
  const maxChars = budgetTokens * 4;

  if (text.length <= maxChars) {
    return {
      text,
      truncated: false,
      estimatedTokens: estimateTokenCount(text)
    };
  }

  const marker = "\n...[truncated to fit context window]...\n";
  const sliceLength = Math.max(0, maxChars - marker.length);
  const trimmed = sliceLength > 0 ? text.slice(0, sliceLength) + marker : "";

  return {
    text: trimmed,
    truncated: true,
    estimatedTokens: estimateTokenCount(trimmed)
  };
}
