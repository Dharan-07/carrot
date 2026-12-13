import { LLMProviderError } from "./llm-provider.js";

export interface HttpRequestOptions extends RequestInit {
  provider: string;
  baseUrl: string;
  path: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
  createError?: (
    message: string,
    opts?: { cause?: unknown; statusCode?: number }
  ) => Error;
}

/**
 * Performs an HTTP request with combined timeout and external AbortSignal handling.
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

  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);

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
      signal: controller.signal
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw makeError(
        `${options.provider} API returned HTTP ${response.status}${errorText ? `: ${errorText}` : ""}`,
        { statusCode: response.status }
      );
    }

    return response;
  } catch (error) {
    if (error instanceof LLMProviderError || error instanceof Error && error.name === "OllamaError") {
      throw error;
    }

    if (timedOut) {
      throw makeError(
        `${options.provider} request timed out after ${options.timeoutMs}ms`,
        { cause: error }
      );
    }

    if (options.signal?.aborted) {
      throw makeError(`${options.provider} request was aborted`, { cause: error });
    }

    const reason = error instanceof Error ? error.message : String(error);
    throw makeError(
      `Failed to connect to ${options.provider} at ${options.baseUrl}: ${reason}`,
      { cause: error }
    );
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Reads a UTF-8 line-delimited stream (NDJSON or SSE) chunk-by-chunk,
 * invoking `onLine` for each complete line.
 */
export async function readLineStream(
  body: ReadableStream<Uint8Array>,
  onLine: (line: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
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
    reader.releaseLock();
  }
}
