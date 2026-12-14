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
npx tsx src/cli/index.ts review --diff --provider api --model gemini-flash-lite-latest

# Only collect changes/files without invoking any LLM
npx tsx src/cli/index.ts review --diff --collect-only

# Target another repository (relative or absolute path)
npx tsx src/cli/index.ts review --diff --path ../other-repo
```

### `carrot test`

Analyzes untested exported symbols (`--file`, `--diff`, or `--all`), generates Vitest unit tests, validates TypeScript syntax, and optionally executes & repairs tests inside an isolated Docker container (`--network none`, read-only repo mount).

| Option | Alias | Description | Default |
|---|---|---|---|
| `--file <path>` | `-f` | Target a single source file | — |
| `--diff` | — | Generate tests for changed/untracked Git files with gaps | — |
| `--all` | — | Analyze or generate tests across repository source files | — |
| `--gaps-only` | — | Only report untested exports (0 AI calls, 0 Docker runs) | `false` |
| `--limit <count>` | — | Max files to generate in `--diff` / `--all` mode (`number` or `all`) | `5` (for `--all`) |
| `--path <directory>` | `-p` | Target repository directory | Current working directory (`process.cwd()`) |
| `--write` | — | Write generated test file(s) to disk | `false` |
| `--out <file>` | `-o` | Custom output test file path (`--file` mode only) | `tests/<relative-path>.test.ts` |
| `--run` | — | Execute generated tests inside an isolated Docker container | `false` |
| `--mutate` | — | Run mutation testing inside Docker (requires `--run`) | `false` |
| `--coverage` | — | Collect Vitest coverage inside Docker (requires `--run`) | `false` |
| `--format <format>` | — | Output format: `terminal` or `json` | `terminal` |

*(Also accepts all AI provider flags from `carrot review`: `--provider`, `-m/--model`, `--api-key`, `--api-base-url`, `--num-ctx`, `--timeout`, `--choose-model`.)*

```powershell
# Scan entire repo locally for untested exports (0 AI/Docker load)
carrot test --all --gaps-only

# Generate and write unit tests only for uncommitted Git changes
carrot test --diff --write

# Generate and syntax-check unit tests for a single file
carrot test --file src/utils/safe-file-reader.ts --write

# Generate tests across ALL untested files in the repo (or cap with --limit 3)
carrot test --all --limit all --write
carrot test --all --limit all --run --write

# Execute in Docker isolation, auto-repair failures, and run mutation checks
carrot test --file src/utils/safe-file-reader.ts --run --mutate --coverage
```

> **PowerShell tip:** When running via `npm run carrot`, PowerShell consumes `--` before forwarding arguments. Use `--%` so flags reach the CLI:
> ```powershell
> npm run carrot --% review --diff
> npm run carrot --% review --all -p C:\path\to\repo
> ```

---

## 2. Persistent Configuration (`carrot config`)

Save your API key, endpoint, default provider, or model once in `~/.carrot/config.json` so you don't need to re-enter them in every terminal session.

| Subcommand | Options / Purpose |
|---|---|
| `carrot config set` | `--provider`, `--api-key`, `--api-base-url`, `--api-model`, `--ollama-model`, `--ollama-base-url`, `--num-ctx` |
| `carrot config show` | Show saved configuration (`apiKey` is masked) |
| `carrot config reset` | Delete `~/.carrot/config.json` |

```powershell
# Save API key once (auto-detects Gemini/Groq/OpenRouter/OpenAI endpoint & default model)
carrot config set --api-key "YOUR_KEY"

# Or override endpoint and model explicitly
carrot config set --api-key "YOUR_KEY" --api-base-url "https://generativelanguage.googleapis.com/v1beta/openai" --api-model "gemini-flash-lite-latest"

# Optional: also make API your default (skips the API / Ollama arrow-key prompt)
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

- Phase 8 — Hardening, project-level `.carrotrc.json`, and npm release packaging
