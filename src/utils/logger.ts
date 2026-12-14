export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

export interface StructuredLogEntry {
  timestamp: string;
  level: Exclude<LogLevel, "silent">;
  event: string;
  data?: Record<string, unknown>;
}

export interface Logger {
  level: LogLevel;
  error(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  info(event: string, data?: Record<string, unknown>): void;
  debug(event: string, data?: Record<string, unknown>): void;
}

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4
};

const SECRET_PATTERN =
  /\b(AIza[0-9A-Za-z_-]{10,}|AQ\.[0-9A-Za-z_.-]{8,}|sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{10,})\b/g;

const ANSI_ESCAPE_PATTERN =
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;

/**
 * Strips ANSI/OSC terminal escape sequences and dangerous control characters
 * to prevent terminal escape injection (CWE-150) when displaying untrusted repo/API strings.
 */
export function stripTerminalControlChars(
  input: string,
  preserveNewlines = false
): string {
  const withoutAnsi = input.replace(ANSI_ESCAPE_PATTERN, "");
  return preserveNewlines
    ? withoutAnsi.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\r]/g, "")
    : withoutAnsi.replace(/[\x00-\x1f\x7f]/g, " ").trim();
}

/**
 * Redacts common API key prefixes before writing diagnostic output.
 */
export function maskSensitiveText(input: string): string {
  return input.replace(SECRET_PATTERN, (match) =>
    match.length <= 8 ? "****" : `${match.slice(0, 4)}...${match.slice(-4)}`
  );
}

export function resolveLogLevel(
  raw?: string,
  env: Record<string, string | undefined> = process.env
): LogLevel {
  const candidate = (raw ?? env.CARROT_LOG_LEVEL ?? "warn").trim().toLowerCase();
  if (
    candidate === "silent" ||
    candidate === "error" ||
    candidate === "warn" ||
    candidate === "info" ||
    candidate === "debug"
  ) {
    return candidate;
  }
  return "warn";
}

/**
 * Creates a lightweight structured logger that writes to stderr (or a custom sink)
 * so `--format json` stdout remains clean and machine-parseable.
 */
export function createLogger(options?: {
  level?: LogLevel;
  json?: boolean;
  sink?: (line: string) => void;
}): Logger {
  const level = options?.level ?? "warn";
  const json = Boolean(options?.json);
  const sink = options?.sink ?? ((line: string) => process.stderr.write(line + "\n"));

  const emit = (
    msgLevel: Exclude<LogLevel, "silent">,
    event: string,
    data?: Record<string, unknown>
  ) => {
    if (LEVEL_PRIORITY[msgLevel] > LEVEL_PRIORITY[level]) {
      return;
    }

    const safeEvent = maskSensitiveText(event);
    if (json) {
      const entry: StructuredLogEntry = {
        timestamp: new Date().toISOString(),
        level: msgLevel,
        event: safeEvent,
        ...(data ? { data } : {})
      };
      sink(maskSensitiveText(JSON.stringify(entry)));
      return;
    }

    const suffix = data ? ` ${maskSensitiveText(JSON.stringify(data))}` : "";
    sink(`[carrot:${msgLevel}] ${safeEvent}${suffix}`);
  };

  return {
    level,
    error: (event, data) => emit("error", event, data),
    warn: (event, data) => emit("warn", event, data),
    info: (event, data) => emit("info", event, data),
    debug: (event, data) => emit("debug", event, data)
  };
}
