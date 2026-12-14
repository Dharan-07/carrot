import { maskSensitiveText } from "../utils/logger.js";
import { fetchWithTimeout, readLineStream, validateHttpBaseUrl } from "./http-utils.js";
import {
  LLMProviderError,
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  type LLMProvider,
  type LLMProviderAvailability
} from "./llm-provider.js";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
export const DEFAULT_API_TIMEOUT_MS = 120_000;
export const API_AVAILABILITY_TIMEOUT_MS = 10_000;

export interface OpenAICompatibleConfig {
  providerName?: string;
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  defaultTimeoutMs?: number;
  requireApiKey?: boolean;
  extraHeaders?: Record<string, string>;
  fetchFn?: typeof fetch;
}

interface RawChatCompletionResponse {
  model?: string;
  choices?: Array<{
    message?: { content?: string | null };
    delta?: { content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  error?: { message?: string } | string;
}

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(chat\/completions|models)$/i, "");
  return validateHttpBaseUrl(trimmed, "API");
}

function inferProviderLabel(baseUrl: string): string {
  const lower = baseUrl.toLowerCase();
  if (lower.includes("generativelanguage.googleapis.com")) {
    return "gemini";
  }
  if (lower.includes("groq.com")) {
    return "groq";
  }
  if (lower.includes("openrouter.ai")) {
    return "openrouter";
  }
  if (lower.includes("api.openai.com")) {
    return "openai";
  }
  return "api";
}

function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1"
    );
  } catch {
    return false;
  }
}

export class OpenAICompatibleClient implements LLMProvider {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly defaultModel: string;
  private readonly defaultTimeoutMs: number;
  private readonly requireApiKey: boolean;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(config: OpenAICompatibleConfig = {}) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? DEFAULT_OPENAI_BASE_URL);
    this.name = config.providerName ?? inferProviderLabel(this.baseUrl);
    const trimmedKey = config.apiKey?.trim() || undefined;
    if (trimmedKey && /[\r\n\0]/.test(trimmedKey)) {
      throw new LLMProviderError("API key contains invalid control characters.", {
        provider: this.name
      });
    }
    this.apiKey = trimmedKey;
    this.defaultModel = config.defaultModel ?? DEFAULT_OPENAI_MODEL;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.requireApiKey =
      config.requireApiKey ?? !isLocalhostUrl(this.baseUrl);
    this.extraHeaders = config.extraHeaders ?? {};
    this.fetchFn = config.fetchFn ?? fetch;
  }

  /**
   * Checks whether the API endpoint is reachable and lists available model IDs.
   */
  async checkAvailability(
    timeoutMs = API_AVAILABILITY_TIMEOUT_MS
  ): Promise<LLMProviderAvailability> {
    if (this.requireApiKey && !this.apiKey) {
      return {
        available: false,
        provider: this.name,
        models: [],
        error: `Missing API key for ${this.name} (${this.baseUrl})`
      };
    }

    try {
      const response = await this.request("/models", {
        method: "GET",
        timeoutMs
      });

      const data = (await response.json()) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ id?: string; name?: string }>;
      };

      const rawList = Array.isArray(data.data)
        ? data.data.map((m) => m.id)
        : Array.isArray(data.models)
          ? data.models.map((m) => m.id ?? m.name)
          : [];

      const models = rawList.filter((id): id is string => Boolean(id));

      return {
        available: true,
        provider: this.name,
        models
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        available: false,
        provider: this.name,
        models: [],
        error: message
      };
    }
  }

  /**
   * Resolves the model name from explicit preference or configured default.
   */
  async selectModel(preferred?: string): Promise<string> {
    const chosen = preferred?.trim() || this.defaultModel;
    if (!chosen) {
      throw new LLMProviderError(`No model configured for ${this.name}`, {
        provider: this.name
      });
    }
    return chosen;
  }

  /**
   * Sends a chat completion request to `/chat/completions` (sync or SSE stream).
   */
  async complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse> {
    if (this.requireApiKey && !this.apiKey) {
      throw new LLMProviderError(
        `API key is required for ${this.name} (${this.baseUrl})`,
        { provider: this.name }
      );
    }

    const model = await this.selectModel(request.model);
    const stream = Boolean(request.stream);
    const startTime = Date.now();

    const responseFormat =
      request.format === "json"
        ? { type: "json_object" }
        : request.format !== undefined
          ? request.format
          : undefined;

    const body: Record<string, unknown> = {
      model,
      messages: request.messages,
      stream,
      ...(request.temperature !== undefined
        ? { temperature: request.temperature }
        : {}),
      ...(request.maxOutputTokens !== undefined
        ? { max_tokens: request.maxOutputTokens }
        : {}),
      ...(responseFormat !== undefined
        ? { response_format: responseFormat }
        : {})
    };

    const response = await this.request("/chat/completions", {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: request.timeoutMs ?? this.defaultTimeoutMs,
      signal: request.signal
    });

    if (!stream) {
      const data = (await response.json()) as RawChatCompletionResponse;
      this.throwIfErrorPayload(data);

      const firstChoice = data.choices?.[0];
      const content = firstChoice?.message?.content ?? "";
      if (!content && firstChoice?.finish_reason === "length") {
        throw new LLMProviderError(
          `${this.name} response was cut off (finish_reason=length) before producing output.`,
          { provider: this.name }
        );
      }

      return {
        provider: this.name,
        model: data.model ?? model,
        content,
        done: true,
        totalDurationMs: Date.now() - startTime,
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens
      };
    }

    if (!response.body) {
      throw new LLMProviderError(
        `${this.name} streaming response has no body`,
        { provider: this.name }
      );
    }

    return this.readSseStream(response.body, model, startTime, request.onToken);
  }

  private async readSseStream(
    body: ReadableStream<Uint8Array>,
    fallbackModel: string,
    startTime: number,
    onToken?: (token: string) => void
  ): Promise<LLMCompletionResponse> {
    let fullContent = "";
    let resolvedModel = fallbackModel;
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let doneReceived = false;

    await readLineStream(body, (line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(":")) {
        return;
      }

      if (!trimmed.startsWith("data:")) {
        return;
      }

      const payload = trimmed.slice("data:".length).trim();
      if (payload === "[DONE]") {
        doneReceived = true;
        return;
      }

      let chunk: RawChatCompletionResponse;
      try {
        chunk = JSON.parse(payload) as RawChatCompletionResponse;
      } catch (error) {
        throw new LLMProviderError(
          `Failed to parse ${this.name} stream chunk`,
          { provider: this.name, cause: error }
        );
      }

      this.throwIfErrorPayload(chunk);

      if (chunk.model) {
        resolvedModel = chunk.model;
      }

      if (chunk.usage) {
        promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
        completionTokens = chunk.usage.completion_tokens ?? completionTokens;
      }

      const token = chunk.choices?.[0]?.delta?.content;
      if (token) {
        fullContent += token;
        onToken?.(token);
      }
    });

    return {
      provider: this.name,
      model: resolvedModel,
      content: fullContent,
      done: doneReceived || true,
      totalDurationMs: Date.now() - startTime,
      promptTokens,
      completionTokens
    };
  }

  private throwIfErrorPayload(data: RawChatCompletionResponse): void {
    if (!data.error) {
      return;
    }

    const message =
      typeof data.error === "string"
        ? data.error
        : data.error.message ?? JSON.stringify(data.error);

    throw new LLMProviderError(
      `${this.name} inference error: ${maskSensitiveText(message)}`,
      {
        provider: this.name
      }
    );
  }

  private async request(
    path: string,
    init: { method: string; body?: string; timeoutMs: number; signal?: AbortSignal }
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...this.extraHeaders,
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {})
    };

    return fetchWithTimeout({
      provider: this.name,
      baseUrl: this.baseUrl,
      path,
      timeoutMs: init.timeoutMs,
      fetchFn: this.fetchFn,
      signal: init.signal,
      method: init.method,
      headers,
      body: init.body
    });
  }
}
