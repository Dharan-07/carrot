import { fetchWithTimeout, readLineStream, validateHttpBaseUrl } from "./http-utils.js";
import {
  LLMProviderError,
  estimateTokenCount,
  fitTextToContext,
  type ContextFitResult,
  type LLMCompletionRequest,
  type LLMCompletionResponse,
  type LLMProvider,
  type LLMProviderAvailability
} from "./llm-provider.js";

export { estimateTokenCount, fitTextToContext, type ContextFitResult };

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const DEFAULT_MODEL_PREFERENCES = [
  "qwen2.5-coder:3b",
  "qwen2.5-coder:7b"
];
export const DEFAULT_NUM_CTX = 4096;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const AVAILABILITY_TIMEOUT_MS = 5_000;

export class OllamaError extends LLMProviderError {
  constructor(message: string, options?: { cause?: unknown; statusCode?: number }) {
    super(message, {
      provider: "Ollama",
      cause: options?.cause,
      statusCode: options?.statusCode
    });
    this.name = "OllamaError";
  }
}

export interface OllamaModelDetails {
  parameter_size?: string;
  quantization_level?: string;
  family?: string;
}

export interface OllamaModelInfo {
  name: string;
  model?: string;
  size?: number;
  modified_at?: string;
  details?: OllamaModelDetails;
}

export interface OllamaAvailabilityResult {
  available: boolean;
  models: OllamaModelInfo[];
  error?: string;
}

export interface OllamaChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface OllamaRequestBase {
  model?: string;
  format?: "json" | Record<string, unknown>;
  stream?: boolean;
  onToken?: (token: string) => void;
  numCtx?: number;
  numPredict?: number;
  repeatPenalty?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OllamaGenerateOptions extends OllamaRequestBase {
  prompt: string;
  system?: string;
}

export interface OllamaChatOptions extends OllamaRequestBase {
  messages: OllamaChatMessage[];
}

export interface OllamaResponse {
  model: string;
  content: string;
  done: boolean;
  totalDurationMs?: number;
  evalCount?: number;
  promptEvalCount?: number;
}

export interface OllamaClientConfig {
  baseUrl?: string;
  defaultModel?: string;
  preferredModels?: string[];
  defaultNumCtx?: number;
  defaultTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

interface RawOllamaChunk {
  model?: string;
  response?: string;
  message?: { role?: string; content?: string };
  done?: boolean;
  error?: string;
  total_duration?: number;
  eval_count?: number;
  prompt_eval_count?: number;
}

function findMatchingModel(
  installed: OllamaModelInfo[],
  candidate: string
): OllamaModelInfo | undefined {
  const exact = installed.find(
    (m) => m.name === candidate || m.model === candidate
  );
  if (exact) {
    return exact;
  }

  if (!candidate.includes(":")) {
    const withLatest = `${candidate}:latest`;
    return installed.find(
      (m) => m.name === withLatest || m.model === withLatest
    );
  }

  return undefined;
}

export class OllamaClient {
  private readonly baseUrl: string;
  private readonly defaultModel?: string;
  private readonly preferredModels: string[];
  private readonly defaultNumCtx: number;
  private readonly defaultTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: OllamaClientConfig = {}) {
    this.baseUrl = validateHttpBaseUrl(
      config.baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
      "Ollama"
    );
    this.defaultModel = config.defaultModel;
    this.preferredModels = config.preferredModels ?? DEFAULT_MODEL_PREFERENCES;
    this.defaultNumCtx = config.defaultNumCtx ?? DEFAULT_NUM_CTX;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  /**
   * Adapts this OllamaClient to the unified `LLMProvider` interface.
   */
  asLLMProvider(): LLMProvider {
    return {
      name: "ollama",
      checkAvailability: async (timeoutMs?: number): Promise<LLMProviderAvailability> => {
        const result = await this.checkAvailability(timeoutMs);
        return {
          available: result.available,
          provider: "ollama",
          models: result.models.map((m) => m.name),
          ...(result.error !== undefined ? { error: result.error } : {})
        };
      },
      selectModel: (preferred?: string) => this.selectModel(preferred),
      complete: (request: LLMCompletionRequest) => this.complete(request)
    };
  }

  /**
   * Executes a provider-agnostic completion request using Ollama `/api/chat`.
   */
  async complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse> {
    const res = await this.chat({
      model: request.model,
      messages: request.messages,
      format: request.format,
      stream: request.stream,
      onToken: request.onToken,
      numCtx: request.maxContextTokens,
      numPredict: request.maxOutputTokens ?? 2048,
      repeatPenalty: 1.15,
      temperature: request.temperature,
      timeoutMs: request.timeoutMs,
      signal: request.signal
    });

    return {
      provider: "ollama",
      model: res.model,
      content: res.content,
      done: res.done,
      totalDurationMs: res.totalDurationMs,
      promptTokens: res.promptEvalCount,
      completionTokens: res.evalCount
    };
  }

  /**
   * Checks whether the Ollama server is reachable and returns installed models.
   */
  async checkAvailability(
    timeoutMs = AVAILABILITY_TIMEOUT_MS
  ): Promise<OllamaAvailabilityResult> {
    try {
      const models = await this.listModels(timeoutMs);
      return { available: true, models };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { available: false, models: [], error: message };
    }
  }

  /**
   * Lists models currently installed in the local Ollama instance.
   */
  async listModels(timeoutMs = AVAILABILITY_TIMEOUT_MS): Promise<OllamaModelInfo[]> {
    const response = await this.request("/api/tags", {
      method: "GET",
      timeoutMs
    });

    const data = (await response.json()) as { models?: OllamaModelInfo[] };
    if (!Array.isArray(data.models)) {
      throw new OllamaError("Unexpected response from Ollama /api/tags");
    }

    return data.models;
  }

  /**
   * Selects an installed model based on explicit preference, client defaults,
   * or the first available model.
   */
  async selectModel(preferred?: string): Promise<string> {
    const installed = await this.listModels();
    if (installed.length === 0) {
      throw new OllamaError(
        "No Ollama models are installed. Pull a model (e.g., `ollama pull qwen2.5-coder:7b`) and try again."
      );
    }

    const explicit = preferred ?? this.defaultModel;
    if (explicit) {
      const match = findMatchingModel(installed, explicit);
      if (!match) {
        const availableNames = installed.map((m) => m.name).join(", ");
        throw new OllamaError(
          `Requested model "${explicit}" is not installed in Ollama. Available models: ${availableNames}`
        );
      }
      return match.name;
    }

    for (const candidate of this.preferredModels) {
      const match = findMatchingModel(installed, candidate);
      if (match) {
        return match.name;
      }
    }

    return installed[0].name;
  }

  /**
   * Sends a completion prompt to `/api/generate` (streaming or non-streaming).
   */
  async generate(options: OllamaGenerateOptions): Promise<OllamaResponse> {
    const model = options.model ?? (await this.selectModel());
    const numCtx = options.numCtx ?? this.defaultNumCtx;
    const stream = Boolean(options.stream);

    if (!Number.isInteger(numCtx) || numCtx <= 0) {
      throw new OllamaError(`numCtx must be a positive integer, got ${numCtx}`);
    }

    const body = {
      model,
      prompt: options.prompt,
      ...(options.system !== undefined ? { system: options.system } : {}),
      ...(options.format !== undefined ? { format: options.format } : {}),
      stream,
      options: {
        num_ctx: numCtx,
        ...(options.numPredict !== undefined
          ? { num_predict: options.numPredict }
          : {}),
        ...(options.repeatPenalty !== undefined
          ? { repeat_penalty: options.repeatPenalty }
          : {}),
        ...(options.temperature !== undefined
          ? { temperature: options.temperature }
          : {})
      }
    };

    return this.executeInference(
      "/api/generate",
      body,
      stream,
      (chunk) => chunk.response ?? "",
      options
    );
  }

  /**
   * Sends a chat conversation to `/api/chat` (streaming or non-streaming).
   */
  async chat(options: OllamaChatOptions): Promise<OllamaResponse> {
    const model = options.model ?? (await this.selectModel());
    const numCtx = options.numCtx ?? this.defaultNumCtx;
    const stream = Boolean(options.stream);

    if (!Number.isInteger(numCtx) || numCtx <= 0) {
      throw new OllamaError(`numCtx must be a positive integer, got ${numCtx}`);
    }

    const body = {
      model,
      messages: options.messages,
      ...(options.format !== undefined ? { format: options.format } : {}),
      stream,
      options: {
        num_ctx: numCtx,
        ...(options.numPredict !== undefined
          ? { num_predict: options.numPredict }
          : {}),
        ...(options.repeatPenalty !== undefined
          ? { repeat_penalty: options.repeatPenalty }
          : {}),
        ...(options.temperature !== undefined
          ? { temperature: options.temperature }
          : {})
      }
    };

    return this.executeInference(
      "/api/chat",
      body,
      stream,
      (chunk) => chunk.message?.content ?? "",
      options
    );
  }

  private async executeInference(
    endpoint: string,
    body: Record<string, unknown>,
    stream: boolean,
    extractToken: (chunk: RawOllamaChunk) => string,
    options: OllamaRequestBase
  ): Promise<OllamaResponse> {
    const response = await this.request(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      signal: options.signal
    });

    if (!stream) {
      const chunk = (await response.json()) as RawOllamaChunk;
      if (chunk.error) {
        throw new OllamaError(`Ollama inference error: ${chunk.error}`);
      }
      return {
        model: chunk.model ?? String(body.model),
        content: extractToken(chunk),
        done: chunk.done ?? true,
        totalDurationMs:
          chunk.total_duration !== undefined
            ? Math.round(chunk.total_duration / 1_000_000)
            : undefined,
        evalCount: chunk.eval_count,
        promptEvalCount: chunk.prompt_eval_count
      };
    }

    if (!response.body) {
      throw new OllamaError("Ollama streaming response has no body");
    }

    return this.readNdjsonStream(
      response.body,
      String(body.model),
      extractToken,
      options.onToken
    );
  }

  private async readNdjsonStream(
    body: ReadableStream<Uint8Array>,
    fallbackModel: string,
    extractToken: (chunk: RawOllamaChunk) => string,
    onToken?: (token: string) => void
  ): Promise<OllamaResponse> {
    let fullContent = "";
    let finalChunk: RawOllamaChunk = {};

    await readLineStream(body, (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }

      let chunk: RawOllamaChunk;
      try {
        chunk = JSON.parse(trimmed) as RawOllamaChunk;
      } catch (error) {
        throw new OllamaError("Failed to parse Ollama stream chunk", {
          cause: error
        });
      }

      if (chunk.error) {
        throw new OllamaError(`Ollama inference error: ${chunk.error}`);
      }

      const token = extractToken(chunk);
      if (token) {
        fullContent += token;
        onToken?.(token);
      }

      finalChunk = chunk;
    });

    return {
      model: finalChunk.model ?? fallbackModel,
      content: fullContent,
      done: finalChunk.done ?? true,
      totalDurationMs:
        finalChunk.total_duration !== undefined
          ? Math.round(finalChunk.total_duration / 1_000_000)
          : undefined,
      evalCount: finalChunk.eval_count,
      promptEvalCount: finalChunk.prompt_eval_count
    };
  }

  private async request(
    path: string,
    init: RequestInit & { timeoutMs: number; signal?: AbortSignal }
  ): Promise<Response> {
    return fetchWithTimeout({
      provider: "Ollama",
      baseUrl: this.baseUrl,
      path,
      timeoutMs: init.timeoutMs,
      fetchFn: this.fetchFn,
      signal: init.signal,
      method: init.method,
      headers: init.headers,
      body: init.body,
      createError: (message, opts) => new OllamaError(message, opts)
    });
  }
}
