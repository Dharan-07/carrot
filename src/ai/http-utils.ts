import { maskSensitiveText } from "../utils/logger.js";
import { LLMProviderError } from "./llm-provider.js";

const TRANSIENT_STATUS_CODES = new Set([429, 502, 503, 504]);
const DEFAULT_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 1000;
const MAX_ERROR_BODY_CHARS = 1500;
const MAX_SETTIMEOUT_MS = 2_147_483_647;

/**
 * Validates that an AI endpoint base URL uses HTTP or HTTPS with no control characters.
 */
export function validateHttpBaseUrl(rawUrl: string, providerLabel = "AI"): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new LLMProviderError(`Invalid ${providerLabel} base URL.`, {
      provider: providerLabel
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LLMProviderError(
      `Invalid ${providerLabel} base URL "${trimmed}".`,
      { provider: providerLabel }
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LLMProviderError(
      `Unsupported protocol "${parsed.protocol}" for ${providerLabel} base URL; expected http: or https:.`,
      { provider: providerLabel }
    );
  }
  return trimmed;
}

export interface HttpRequestOptions extends RequestInit {
  provider: string;
  baseUrl: string;
  path: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
  maxRetries?: number;
  retryDelayMs?: number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  createError?: (
    message: string,
    opts?: { cause?: unknown; statusCode?: number }
  ) => Error;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };

    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Performs an HTTP request with combined timeout, external AbortSignal handling,
 * and exponential backoff retry on transient HTTP status codes (429, 502, 503, 504).
 */
export async function fetchWithTimeout(
  options: HttpRequestOptions
): Promise<Response> {
  const makeError =
    options.createError ??
    ((message, opts) =>
      new LLMProviderError(message, {
        provider: options.provider,
        cause: opts?.cause,
        statusCode: opts?.statusCode
      }));

  const maxRetries = options.maxRetries ?? DEFAULT_TRANSIENT_RETRIES;
  const baseDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const sleep = options.sleepFn ?? defaultSleep;
  const effectiveTimeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, MAX_SETTIMEOUT_MS)
      : 120_000;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeoutMs);

    const onExternalAbort = (): void => {
      controller.abort();
    };

    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw makeError(`${options.provider} request was aborted`);
      }
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const response = await options.fetchFn(`${options.baseUrl}${options.path}`, {
        method: options.method,
        headers: options.headers,
        body: options.body,
        redirect: "manual",
        signal: controller.signal
      });

      if (response.status >= 300 && response.status < 400) {
        throw makeError(
          `${options.provider} refused HTTP ${response.status} redirect for security.`,
          { statusCode: response.status }
        );
      }

      if (!response.ok) {
        const rawErrorText = await response.text().catch(() => "");
        const errorText = maskSensitiveText(
          rawErrorText.slice(0, MAX_ERROR_BODY_CHARS)
        );
        const isHardQuotaLimit =
          response.status === 429 &&
          /insufficient_quota|exceeded your current quota|billing|RESOURCE_EXHAUSTED/i.test(
            errorText
          );

        if (
          TRANSIENT_STATUS_CODES.has(response.status) &&
          !isHardQuotaLimit &&
          attempt < maxRetries
        ) {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onExternalAbort);

          const retryAfterRaw = response.headers.get("retry-after");
          const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN;
          const delayMs =
            Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.min(retryAfterSec * 1000, 10_000)
              : baseDelayMs * 2 ** attempt;

          await sleep(delayMs, options.signal);
          continue;
        }

        throw makeError(
          `${options.provider} API returned HTTP ${response.status}${errorText ? `: ${errorText}` : ""}`,
          { statusCode: response.status }
        );
      }

      return response;
    } catch (error) {
      if (
        error instanceof LLMProviderError ||
        (error instanceof Error && error.name === "OllamaError")
      ) {
        throw error;
      }

      if (timedOut) {
        throw makeError(
          `${options.provider} request timed out after ${effectiveTimeoutMs}ms`,
          { cause: error }
        );
      }

      if (options.signal?.aborted) {
        throw makeError(`${options.provider} request was aborted`, { cause: error });
      }

      const reason = maskSensitiveText(
        error instanceof Error ? error.message : String(error)
      );
      throw makeError(
        `Failed to connect to ${options.provider} at ${options.baseUrl}: ${reason}`,
        { cause: error }
      );
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  throw makeError(`${options.provider} request failed after retries`);
}

/**
 * Reads a UTF-8 line-delimited stream (NDJSON or SSE) chunk-by-chunk,
 * invoking `onLine` for each complete line.
 */
export async function readLineStream(
  body: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw new Error("Stream aborted");
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        onLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      onLine(buffer);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
