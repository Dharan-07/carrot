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

/**
 * Loads project-level `.carrotrc.json` from `repoRoot` if present.
 * Never reads `apiKey` from a repository config file to prevent accidental secret leakage.
 */
export async function loadProjectConfig(
  repoRoot: string
): Promise<Omit<CarrotConfig, "apiKey">> {
  const projectConfigPath = join(repoRoot, PROJECT_CONFIG_FILENAME);
  const rawConfig = await loadCarrotConfig(projectConfigPath);
  const { apiKey: _ignoredSecret, ...safeProjectConfig } = rawConfig;
  return safeProjectConfig;
}

/**
 * Merges global user config with project-level overrides (project wins, excluding secrets).
 */
export function resolveEffectiveConfig(
  userConfig: CarrotConfig,
  projectConfig: Omit<CarrotConfig, "apiKey">
): CarrotConfig {
  return {
    ...userConfig,
    ...projectConfig,
    apiKey: userConfig.apiKey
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
