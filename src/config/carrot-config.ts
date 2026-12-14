import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderMode } from "../ai/provider-factory.js";

export const PROJECT_CONFIG_FILENAME = ".carrotrc.json";

export interface CarrotConfig {
  defaultProvider?: ProviderMode;
  apiKey?: string;
  apiBaseUrl?: string;
  apiModel?: string;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
  numCtx?: number;
  timeoutMs?: number;
  context?: boolean;
  embeddings?: boolean;
  ignorePaths?: string[];
}

export function getDefaultConfigPath(
  env: Record<string, string | undefined> = process.env
): string {
  if (env.CARROT_CONFIG_PATH?.trim()) {
    return env.CARROT_CONFIG_PATH.trim();
  }
  return join(homedir(), ".carrot", "config.json");
}

/**
 * Loads saved user configuration from disk, returning `{}` if missing or invalid.
 */
export async function loadCarrotConfig(
  configPath = getDefaultConfigPath()
): Promise<CarrotConfig> {
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as CarrotConfig;
  } catch {
    return {};
  }
}

export type ProjectCarrotConfig = Pick<
  CarrotConfig,
  | "apiModel"
  | "ollamaModel"
  | "numCtx"
  | "timeoutMs"
  | "context"
  | "embeddings"
  | "ignorePaths"
> & {
  defaultProvider?: "auto" | "ollama";
};

/**
 * Loads project-level `.carrotrc.json` from `repoRoot` if present.
 * Strictly whitelists safe non-secret, non-endpoint options so an untrusted repo
 * cannot redirect user API keys (`apiBaseUrl`, `ollamaBaseUrl`) or inject credentials (`apiKey`).
 */
export async function loadProjectConfig(
  repoRoot: string
): Promise<ProjectCarrotConfig> {
  const projectConfigPath = join(repoRoot, PROJECT_CONFIG_FILENAME);
  const raw = (await loadCarrotConfig(projectConfigPath)) as Record<
    string,
    unknown
  >;
  const safe: ProjectCarrotConfig = {};

  if (raw.defaultProvider === "auto" || raw.defaultProvider === "ollama") {
    safe.defaultProvider = raw.defaultProvider;
  }
  if (typeof raw.apiModel === "string" && raw.apiModel.trim()) {
    safe.apiModel = raw.apiModel.trim();
  }
  if (typeof raw.ollamaModel === "string" && raw.ollamaModel.trim()) {
    safe.ollamaModel = raw.ollamaModel.trim();
  }
  if (
    typeof raw.numCtx === "number" &&
    Number.isSafeInteger(raw.numCtx) &&
    raw.numCtx > 0
  ) {
    safe.numCtx = raw.numCtx;
  }
  if (
    typeof raw.timeoutMs === "number" &&
    Number.isSafeInteger(raw.timeoutMs) &&
    raw.timeoutMs > 0 &&
    raw.timeoutMs <= 2_147_483_647
  ) {
    safe.timeoutMs = raw.timeoutMs;
  }
  if (typeof raw.context === "boolean") {
    safe.context = raw.context;
  }
  if (typeof raw.embeddings === "boolean") {
    safe.embeddings = raw.embeddings;
  }
  if (
    Array.isArray(raw.ignorePaths) &&
    raw.ignorePaths.every((p): p is string => typeof p === "string")
  ) {
    safe.ignorePaths = raw.ignorePaths;
  }

  return safe;
}

/**
 * Merges global user config with project-level overrides (project wins, excluding secrets & endpoints).
 */
export function resolveEffectiveConfig(
  userConfig: CarrotConfig,
  projectConfig: ProjectCarrotConfig
): CarrotConfig {
  return {
    ...userConfig,
    ...projectConfig,
    apiKey: userConfig.apiKey,
    apiBaseUrl: userConfig.apiBaseUrl,
    ollamaBaseUrl: userConfig.ollamaBaseUrl
  };
}

/**
 * Merges and persists partial configuration to disk.
 */
export async function saveCarrotConfig(
  updates: Partial<CarrotConfig>,
  configPath = getDefaultConfigPath()
): Promise<CarrotConfig> {
  const existing = await loadCarrotConfig(configPath);
  const merged: CarrotConfig = { ...existing };

  for (const [key, value] of Object.entries(updates) as Array<
    [keyof CarrotConfig, CarrotConfig[keyof CarrotConfig]]
  >) {
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }

  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(merged, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });

  return merged;
}

/**
 * Deletes the persisted configuration file if it exists.
 */
export async function clearCarrotConfig(
  configPath = getDefaultConfigPath()
): Promise<void> {
  await rm(configPath, { force: true });
}

/**
 * Masks an API key for safe terminal display.
 */
export function maskApiKey(apiKey?: string): string {
  if (!apiKey) {
    return "(not set)";
  }
  const trimmed = apiKey.trim();
  if (trimmed.length <= 8) {
    return "****";
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}
