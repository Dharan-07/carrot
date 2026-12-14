import { emitKeypressEvents, type Key } from "node:readline";
import { createInterface } from "node:readline/promises";
import { validateHttpBaseUrl } from "../ai/http-utils.js";
import { OllamaClient } from "../ai/ollama-client.js";
import { OpenAICompatibleClient } from "../ai/openai-compatible-client.js";
import type { ProviderMode } from "../ai/provider-factory.js";
import { saveCarrotConfig, type CarrotConfig } from "../config/carrot-config.js";
import { stripTerminalControlChars } from "../utils/logger.js";

export interface PromptSelectionInput {
  model?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  savedConfig?: CarrotConfig;
  env?: Record<string, string | undefined>;
}

export interface PromptSelectionResult {
  provider: ProviderMode;
  model?: string;
  apiKey?: string;
  apiBaseUrl?: string;
}

export interface InteractivePromptDeps {
  select?: (title: string, choices: string[]) => Promise<number>;
  ask?: (question: string) => Promise<string>;
  log?: (message: string) => void;
  listOllamaModels?: () => Promise<string[]>;
  listApiModels?: (baseUrl: string, apiKey: string) => Promise<string[]>;
  saveConfig?: (updates: Partial<CarrotConfig>) => Promise<CarrotConfig>;
}

export interface DetectedApiPreset {
  label: string;
  baseUrl: string;
  defaultModel: string;
  fallbackModels: string[];
}

const API_PRESETS: DetectedApiPreset[] = [
  {
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    fallbackModels: ["gpt-4o-mini", "gpt-4o", "o4-mini"]
  },
  {
    label: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-flash-lite-latest",
    fallbackModels: [
      "gemini-flash-lite-latest",
      "gemini-flash-latest",
      "gemini-3.5-flash-lite"
    ]
  },
  {
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    fallbackModels: [
      "llama-3.3-70b-versatile",
      "qwen-2.5-coder-32b",
      "mixtral-8x7b-32768"
    ]
  },
  {
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "qwen/qwen-2.5-coder-32b-instruct",
    fallbackModels: [
      "qwen/qwen-2.5-coder-32b-instruct",
      "anthropic/claude-3.5-sonnet",
      "openai/gpt-4o-mini"
    ]
  }
];

const CUSTOM_MODEL_OPTION = "Enter custom model name";
const MAX_DISPLAYED_MODELS = 15;

/**
 * Infers the provider mode when a user explicitly passes `--model` without `--provider`.
 */
export function inferProviderFromModel(
  model: string | undefined,
  hasApiCredentials: boolean
): ProviderMode | undefined {
  if (!model) {
    return undefined;
  }

  const trimmed = model.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.includes(":") && !trimmed.includes("/")) {
    return "ollama";
  }

  if (
    hasApiCredentials &&
    (trimmed.includes("/") ||
      /^(gemini-|gpt-|o[134](?:-|$)|claude-)/i.test(trimmed))
  ) {
    return "api";
  }

  return undefined;
}

/**
 * Infers the OpenAI-compatible API endpoint and default model from common API key prefixes.
 */
export function detectApiPresetFromKey(
  apiKey: string
): DetectedApiPreset | undefined {
  const key = apiKey.trim();
  if (key.startsWith("AIza") || key.startsWith("AQ.")) {
    return API_PRESETS[1];
  }
  if (key.startsWith("gsk_")) {
    return API_PRESETS[2];
  }
  if (key.startsWith("sk-or-")) {
    return API_PRESETS[3];
  }
  if (key.startsWith("sk-")) {
    return API_PRESETS[0];
  }
  return undefined;
}

function findPresetByBaseUrl(baseUrl: string): DetectedApiPreset | undefined {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  return API_PRESETS.find((preset) => preset.baseUrl === normalized);
}

function normalizeModelId(id: string): string {
  const clean = stripTerminalControlChars(id);
  return clean.startsWith("models/") ? clean.slice("models/".length) : clean;
}

const NON_TEXT_CHAT_MODEL_PATTERN =
  /(?:^|[-_/])(tts|image|imagen|veo|embed|embedding|whisper|dall-e|moderation|audio|realtime|aqa|banana)(?:$|[-_/])/i;

function isTextChatModel(id: string): boolean {
  return !NON_TEXT_CHAT_MODEL_PATTERN.test(id);
}

function buildApiModelChoices(
  fetchedModels: string[],
  suggestedModel: string,
  fallbackModels: string[] = []
): string[] {
  const unique = new Set<string>();
  const normalizedFetched = fetchedModels
    .map(normalizeModelId)
    .filter((id) => Boolean(id) && isTextChatModel(id));

  if (suggestedModel) {
    unique.add(suggestedModel);
  }

  const pool =
    normalizedFetched.length > 0 ? normalizedFetched : fallbackModels;

  for (const id of pool) {
    if (unique.size >= MAX_DISPLAYED_MODELS) {
      break;
    }
    unique.add(id);
  }

  return [...unique, CUSTOM_MODEL_OPTION];
}

/**
 * Interactive arrow-key (↑/↓ + Enter) terminal selector using Node's built-in readline.
 */
export async function selectMenuOption(
  title: string,
  choices: string[]
): Promise<number> {
  if (choices.length === 0) {
    throw new Error("Menu choices cannot be empty.");
  }

  const stdin = process.stdin;
  const output = process.stderr;

  if (!stdin.isTTY) {
    throw new Error("Interactive arrow-key selection requires a TTY terminal.");
  }

  emitKeypressEvents(stdin);
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode(true);
  stdin.resume();

  let selectedIndex = 0;

  const render = (initial: boolean): void => {
    if (!initial) {
      output.write(`\x1b[${choices.length}A`);
    }
    for (let i = 0; i < choices.length; i++) {
      const safeChoice = stripTerminalControlChars(choices[i]);
      const marker = i === selectedIndex ? "\x1b[36m❯\x1b[0m" : " ";
      const label =
        i === selectedIndex ? `\x1b[1m${safeChoice}\x1b[0m` : safeChoice;
      output.write(`\r\x1b[2K  ${marker} ${label}\n`);
    }
  };

  output.write("\x1b[?25l");
  output.write(`\n${title} \x1b[2m(↑/↓ to move, Enter to select)\x1b[0m\n`);
  render(true);

  return await new Promise<number>((resolve, reject) => {
    const cleanup = (): void => {
      stdin.removeListener("keypress", onKeypress);
      if (stdin.isTTY) {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
      output.write("\x1b[?25h");
    };

    const onKeypress = (str: string, key: Key): void => {
      if ((key?.ctrl && key.name === "c") || key?.name === "escape") {
        cleanup();
        reject(new Error("Selection cancelled."));
        return;
      }

      if (key?.name === "up" || str === "k") {
        selectedIndex = (selectedIndex - 1 + choices.length) % choices.length;
        render(false);
        return;
      }

      if (key?.name === "down" || str === "j") {
        selectedIndex = (selectedIndex + 1) % choices.length;
        render(false);
        return;
      }

      if (key?.name === "return" || key?.name === "enter") {
        cleanup();
        resolve(selectedIndex);
      }
    };

    stdin.on("keypress", onKeypress);
  });
}

async function askLine(question: string): Promise<string> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/**
 * Interactively prompts the user via arrow keys to choose between API and Ollama,
 * lists available models for the selected provider, and optionally saves API settings.
 */
export async function promptProviderSelection(
  input: PromptSelectionInput = {},
  deps: InteractivePromptDeps = {}
): Promise<PromptSelectionResult> {
  const env = input.env ?? process.env;
  const saved = input.savedConfig ?? {};
  const log = deps.log ?? ((msg: string) => console.error(msg));
  const select = deps.select ?? selectMenuOption;
  const ask = deps.ask ?? askLine;
  const saveConfig = deps.saveConfig ?? ((updates) => saveCarrotConfig(updates));

  const listOllamaModels =
    deps.listOllamaModels ??
    (async () => {
      const client = new OllamaClient({
        baseUrl: env.OLLAMA_BASE_URL ?? saved.ollamaBaseUrl
      });
      const status = await client.checkAvailability();
      return status.available ? status.models.map((m) => m.name) : [];
    });

  const listApiModels =
    deps.listApiModels ??
    (async (baseUrl: string, apiKey: string) => {
      const client = new OpenAICompatibleClient({ baseUrl, apiKey });
      const status = await client.checkAvailability();
      return status.available ? status.models : [];
    });

  const providerIndex = await select("Select AI provider:", ["API", "Ollama"]);

  if (providerIndex === 0) {
    let apiKey =
      input.apiKey ??
      env.CARROT_API_KEY ??
      env.OPENAI_API_KEY ??
      saved.apiKey ??
      "";
    let apiBaseUrl =
      input.apiBaseUrl ??
      env.CARROT_API_BASE_URL ??
      env.OPENAI_BASE_URL ??
      saved.apiBaseUrl ??
      "";
    let model = input.model ?? env.CARROT_MODEL ?? env.OPENAI_MODEL;
    let promptedForApiConfig = false;

    if (!apiKey.trim()) {
      promptedForApiConfig = true;
      const enteredKey = (await ask("Enter API key: ")).trim();
      if (!enteredKey) {
        throw new Error("API key is required for API mode.");
      }
      apiKey = enteredKey;
    }

    const detected = detectApiPresetFromKey(apiKey);
    let selectedPreset = detected;

    if (!apiBaseUrl) {
      if (detected) {
        apiBaseUrl = detected.baseUrl;
        promptedForApiConfig = true;
        log(`Detected ${detected.label} API from key.`);
      } else {
        promptedForApiConfig = true;
        const apiChoiceIdx = await select("Select API service:", [
          ...API_PRESETS.map((p) => p.label),
          "Custom URL"
        ]);
        if (apiChoiceIdx < API_PRESETS.length) {
          selectedPreset = API_PRESETS[apiChoiceIdx];
          apiBaseUrl = selectedPreset.baseUrl;
        } else {
          const customUrl = (await ask("Enter API Base URL: ")).trim();
          if (!customUrl) {
            throw new Error("API Base URL is required for custom URL.");
          }
          apiBaseUrl = validateHttpBaseUrl(customUrl, "API");
        }
      }
    } else if (!selectedPreset) {
      selectedPreset = findPresetByBaseUrl(apiBaseUrl);
    }

    const suggestedModel =
      selectedPreset?.defaultModel ?? API_PRESETS[0].defaultModel;

    if (!model) {
      const fetchedModels = await listApiModels(
        apiBaseUrl.trim(),
        apiKey.trim()
      ).catch(() => []);
      const modelChoices = buildApiModelChoices(
        fetchedModels,
        suggestedModel,
        selectedPreset?.fallbackModels ?? []
      );
      const modelIdx = await select("Select API model:", modelChoices);

      if (modelChoices[modelIdx] === CUSTOM_MODEL_OPTION) {
        const enteredModel = (
          await ask(`Enter model name (default ${suggestedModel}): `)
        ).trim();
        model = enteredModel || suggestedModel;
      } else {
        model = modelChoices[modelIdx];
      }
    }

    const needsSave =
      promptedForApiConfig &&
      (apiKey.trim() !== saved.apiKey ||
        apiBaseUrl.trim() !== saved.apiBaseUrl);

    if (needsSave) {
      const saveIdx = await select("Save API key & URL for future runs?", [
        "Yes",
        "No"
      ]);
      if (saveIdx === 0) {
        await saveConfig({
          apiKey: apiKey.trim(),
          apiBaseUrl: apiBaseUrl.trim()
        });
        log("Saved API settings for future runs.");
      }
    }

    return {
      provider: "api",
      apiKey: apiKey.trim(),
      apiBaseUrl: apiBaseUrl.trim(),
      model
    };
  }

  if (providerIndex === 1) {
    let model =
      input.model ?? env.CARROT_MODEL ?? env.OLLAMA_MODEL ?? saved.ollamaModel;

    if (!model) {
      const installed = (await listOllamaModels().catch(() => [])).filter((m) =>
        isTextChatModel(m)
      );
      if (installed.length > 0) {
        const modelChoices = ["Auto-select best installed", ...installed];
        const modelIdx = await select("Select Ollama model:", modelChoices);
        if (modelIdx > 0) {
          model = installed[modelIdx - 1];
        }
      }
    }

    return {
      provider: "ollama",
      ...(model ? { model } : {})
    };
  }

  throw new Error(`Invalid provider index: ${providerIndex}`);
}
