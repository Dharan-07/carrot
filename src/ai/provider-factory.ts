import { LLMProviderError, type LLMProvider } from "./llm-provider.js";
import { OllamaClient } from "./ollama-client.js";
import { OpenAICompatibleClient } from "./openai-compatible-client.js";

export type ProviderMode =
  | "auto"
  | "ollama"
  | "api"
  | "openai"
  | "openai-compatible";

export interface ProviderFactoryOptions {
  provider?: ProviderMode;
  model?: string;
  ollamaBaseUrl?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  preferredLocalModels?: string[];
  numCtx?: number;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}

function normalizeProviderMode(raw?: string): ProviderMode {
  const value = (raw ?? "auto").trim().toLowerCase();
  if (
    value === "auto" ||
    value === "ollama" ||
    value === "api" ||
    value === "openai" ||
    value === "openai-compatible"
  ) {
    return value;
  }

  throw new LLMProviderError(
    `Unsupported AI provider "${raw}". Expected one of: auto, ollama, api.`,
    { provider: "factory" }
  );
}

function buildOllamaProvider(
  options: ProviderFactoryOptions,
  env: Record<string, string | undefined>
): LLMProvider {
  const client = new OllamaClient({
    baseUrl: options.ollamaBaseUrl ?? env.OLLAMA_BASE_URL,
    defaultModel: options.model ?? env.CARROT_MODEL ?? env.OLLAMA_MODEL,
    preferredModels: options.preferredLocalModels,
    defaultNumCtx: options.numCtx,
    defaultTimeoutMs: options.timeoutMs,
    fetchFn: options.fetchFn
  });

  return client.asLLMProvider();
}

function buildOpenAICompatibleProvider(
  options: ProviderFactoryOptions,
  env: Record<string, string | undefined>
): LLMProvider {
  return new OpenAICompatibleClient({
    baseUrl:
      options.apiBaseUrl ?? env.CARROT_API_BASE_URL ?? env.OPENAI_BASE_URL,
    apiKey: options.apiKey ?? env.CARROT_API_KEY ?? env.OPENAI_API_KEY,
    defaultModel: options.model ?? env.CARROT_MODEL ?? env.OPENAI_MODEL,
    defaultTimeoutMs: options.timeoutMs,
    fetchFn: options.fetchFn
  });
}

/**
 * Instantiates a specific `LLMProvider` synchronously (`ollama` or `openai-compatible`/`openai`).
 */
export function createLLMProvider(options: ProviderFactoryOptions = {}): LLMProvider {
  const env = options.env ?? process.env;
  const mode = normalizeProviderMode(options.provider ?? env.CARROT_PROVIDER);

  if (mode === "ollama") {
    return buildOllamaProvider(options, env);
  }

  if (mode === "api" || mode === "openai" || mode === "openai-compatible") {
    return buildOpenAICompatibleProvider(options, env);
  }

  throw new LLMProviderError(
    'Provider mode "auto" requires async resolution; call resolveLLMProvider() instead.',
    { provider: "factory" }
  );
}

/**
 * Dynamically resolves an `LLMProvider`:
 * - Explicit `ollama` or `openai-compatible`/`openai` returns that provider directly.
 * - `auto` checks local Ollama first; if unavailable or empty, falls back to a
 *   configured third-party OpenAI-compatible API when an API key or custom URL is present.
 */
export async function resolveLLMProvider(
  options: ProviderFactoryOptions = {}
): Promise<LLMProvider> {
  const env = options.env ?? process.env;
  const mode = normalizeProviderMode(options.provider ?? env.CARROT_PROVIDER);

  if (mode !== "auto") {
    return createLLMProvider(options);
  }

  const ollamaProvider = buildOllamaProvider(options, env);
  const ollamaStatus = await ollamaProvider.checkAvailability();

  if (ollamaStatus.available && ollamaStatus.models.length > 0) {
    return ollamaProvider;
  }

  const apiKey = options.apiKey ?? env.CARROT_API_KEY ?? env.OPENAI_API_KEY;
  const apiBaseUrl =
    options.apiBaseUrl ?? env.CARROT_API_BASE_URL ?? env.OPENAI_BASE_URL;

  if (apiKey?.trim() || apiBaseUrl?.trim()) {
    return buildOpenAICompatibleProvider(options, env);
  }

  const ollamaReason = ollamaStatus.available
    ? "Ollama is running but has no models installed"
    : ollamaStatus.error ?? "Ollama is not reachable";

  throw new LLMProviderError(
    `No AI provider is ready. Local Ollama check failed (${ollamaReason}), and no third-party API key (CARROT_API_KEY or OPENAI_API_KEY) was provided.`,
    { provider: "factory" }
  );
}
