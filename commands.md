# CARROT — Commands Reference

> **Living Document:** This file lists all currently available CLI commands, npm scripts, and development commands. It is updated as new commands and options are added in each phase.

---

## 1. Carrot CLI (`src/cli/index.ts`)

### Run via `tsx` (no build step required)

```powershell
# Show top-level help and version
npx tsx src/cli/index.ts --help
npx tsx src/cli/index.ts --version

# Show help for the review command
npx tsx src/cli/index.ts review --help
```

### `carrot review`

Collects code from a target repository in one of two mutually exclusive modes (`--diff` or `--all`), runs AI code review (local Ollama or third-party API), and prints or exports a structured report.

| Option | Alias | Description | Default |
|---|---|---|---|
| `--diff` | — | Review staged, unstaged, and untracked Git changes | — |
| `--all` | — | Scan and review all eligible source files in the repository | — |
| `--path <directory>` | `-p` | Target repository directory | Current working directory (`process.cwd()`) |
| `--provider <mode>` | — | AI provider: `auto`, `ollama`, `api` | Arrow-key prompt in TTY (`API` / `Ollama`), or `auto` in non-TTY |
| `--model <name>` | `-m` | Override model name (e.g. `qwen2.5-coder:3b`, `gpt-4o-mini`) | Auto-selected |
| `--api-key <key>` | — | API key for third-party API provider | `CARROT_API_KEY` / `OPENAI_API_KEY` |
| `--api-base-url <url>` | — | Base URL for third-party API | Auto-detected from key or `https://api.openai.com/v1` |
| `--num-ctx <tokens>` | — | Context window size in tokens (e.g. `4096`, `8192`) | `4096` (Ollama) / `8192` (review cap) |
| `--timeout <ms>` | — | Request timeout in milliseconds | `120000` |
| `--format <format>` | `-f` | Output format: `terminal` or `json` | `terminal` |
| `-o, --out <file>` | `-o` | Write report output to a file | — |
| `--collect-only` | — | Collect Git changes or scan files without running AI inference | `false` |
| `--choose-model` | — | Re-open the interactive model selector even when a model is saved | `false` |
| `--context` | — | Include AST and file dependency context in review prompts | `false` |
| `--embeddings` | — | Enable `nomic-embed-text` semantic context retrieval | `false` |

```powershell
# Interactive mode (arrow-key menu: API or Ollama; auto-detects Gemini/Groq/OpenRouter/OpenAI from key)
npx tsx src/cli/index.ts review --diff

# Fast local review with 3B model and 4096 context window (great for 4 GB VRAM)
npx tsx src/cli/index.ts review --diff --provider ollama --model qwen2.5-coder:3b --num-ctx 4096

# Full-repo review exported as JSON
npx tsx src/cli/index.ts review --all --format json --out report.json

# Use a third-party API (e.g. Gemini, OpenAI, Groq, OpenRouter)
$env:CARROT_API_KEY="your-key"
npx tsx src/cli/index.ts review --diff --provider api --model gemini-3.8-flash

# Only collect changes/files without invoking any LLM
npx tsx src/cli/index.ts review --diff --collect-only

# Target another repository (relative or absolute path)
npx tsx src/cli/index.ts review --diff --path ../other-repo
```

> **PowerShell tip:** When running via `npm run carrot`, PowerShell consumes `--` before forwarding arguments. Use `--%` so flags reach the CLI:
> ```powershell
> npm run carrot --% review --diff
> npm run carrot --% review --all -p C:\path\to\repo
> ```

---

## 2. Persistent Configuration (`carrot config`)

Save your API key, endpoint, default provider, or model once in `~/.carrot/config.json` so you don't need to re-enter them in every terminal session.

```powershell
# Save API key once (auto-detects Gemini/Groq/OpenRouter/OpenAI endpoint & default model)
carrot config set --api-key "YOUR_KEY"

# Or override endpoint and model explicitly
carrot config set --api-key "YOUR_KEY" --api-base-url "https://generativelanguage.googleapis.com/v1beta/openai" --api-model "gemini-3.5-flash-lite"

# Optional: also make API your default (skips the 1. API / 2. Ollama prompt)
carrot config set --provider api

# View saved settings (API key is masked)
carrot config show

# Clear saved settings
carrot config reset
```

*(You can also save API settings directly when prompted during `carrot review --diff`.)*

---

## 3. Build & Run Compiled CLI

```powershell
# Compile TypeScript to dist/
npm run build

# Run the compiled CLI directly with Node.js
node dist/cli/index.js --help
node dist/cli/index.js review --diff
node dist/cli/index.js review --all
```

---

## 4. Testing & Type-Checking

```powershell
# Run the full Vitest test suite
npm test

# Run Vitest directly (or filter to a specific test file)
npx vitest run
npx vitest run tests/cli/cli.test.ts

# Type-check TypeScript without emitting files
npx tsc --noEmit
```

---

## 5. Planned Commands (Upcoming Phases)

- `carrot test --file <path>` — autonomous test generation & Docker execution (Phase 7)
