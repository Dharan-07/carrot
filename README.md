# Carrot

**Local AI Code Reviewer & Autonomous Test Engineer**

Carrot combines deterministic repository analysis, Git diff/file collection, local or cloud LLM reasoning, Zod schema + evidence validation, and Docker-isolated test execution in a single TypeScript CLI.

## Requirements

- **Node.js** `>= 22.12.0` (tested on Node 22)
- **Git** (for `--diff` reviews and repository root discovery)
- **Ollama** (optional, for 100% local LLM inference) or an API key (Gemini, OpenAI, Groq, OpenRouter, or custom OpenAI-compatible endpoint)
- **Docker** (required only when running `carrot test --run` / `--mutate`)

## Installation

Install globally from npm:

```bash
npm install -g @dharanisha/carrot
```

Or build locally from source:

```bash
npm install
npm run build
npm link
```

Verify installation:

```bash
carrot --version
carrot --help
```

## Quick Start

### 1. Review code changes (`--diff`) or the full repo (`--all`)

```bash
carrot review --diff
carrot review --all --context
carrot review --diff --provider ollama -m qwen2.5-coder:3b
carrot review --all --format json --out report.json
```

### 2. Audit coverage gaps & generate/verify tests (`carrot test`)

```bash
# Offline AST coverage gap audit (no AI calls)
carrot test --all --gaps-only

# Generate, run in isolated Docker (--network none), and write test file
carrot test --file src/example.ts --run --write

# Fill gaps across top N files without overwriting existing tests
carrot test --all --limit 3 --run --write

# Evaluate test strength with mutation testing inside Docker
carrot test --file src/example.ts --run --mutate
```

> Existing `*.test.ts` files are never overwritten by `--write`; generated gap tests go to `*.generated.test.ts` unless `--out` or `--force` is passed.

### 3. Manage persistent settings (`carrot config`)

```bash
carrot config set --api-key "YOUR_KEY"
carrot config show
carrot config reset
```

User credentials are stored in `~/.carrot/config.json` (`0600`).

### 4. Project-level config (`.carrotrc.json`)

Add an optional `.carrotrc.json` at your repository root for non-secret team defaults:

```json
{
  "defaultProvider": "ollama",
  "ollamaModel": "qwen2.5-coder:3b",
  "context": true,
  "timeoutMs": 120000
}
```

> `apiKey` is intentionally ignored if placed inside `.carrotrc.json`.

## Architecture & Docs

- [ROADMAP.md](./ROADMAP.md) — Milestone tracker (Phases 1–8)
- [flow.md](./flow.md) — End-to-end architecture & module flow
- [commands.md](./commands.md) — Complete CLI command reference
