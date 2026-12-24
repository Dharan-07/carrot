# Carrot — *RoadRunner * (`v1.0.x`)

[![npm version](https://img.shields.io/npm/v/@dharanisha/carrot)](https://www.npmjs.com/package/@dharanisha/carrot)
[![CI](https://github.com/Dharan-07/carrot/actions/workflows/ci.yml/badge.svg)](https://github.com/Dharan-07/carrot/actions/workflows/ci.yml)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](./LICENSE)

**Keep your hands on the code—let the model handle the bugs, gaps, and tests.**

Carrot is a local-first AI code reviewer and Docker-isolated test engineer CLI that combines deterministic repository analysis, Git diff/file collection, local or cloud LLM reasoning, Zod schema + evidence validation, and `--network none` Docker test execution in a single TypeScript package.

## Try in 1 Command (`npx`)

```bash
# Offline AST coverage gap audit (zero AI calls or API keys needed)
npx @dharanisha/carrot test --all --gaps-only

# Review uncommitted local changes vs HEAD (Ollama or API key)
npx @dharanisha/carrot review --diff
```

## Why Carrot?

- **Local or Cloud AI:** Run 100% locally via Ollama (`qwen2.5-coder:3b` / `7b` tuned for 4 GB VRAM) or connect your own API key (Gemini, OpenAI, Groq, OpenRouter, or custom OpenAI-compatible endpoints).
- **Grounded Findings Only:** Zod schema validation + required source `evidence` quotes drop hallucinated files and duplicate noise.
- **Safe Isolated Test Execution:** AI-generated tests never run on your host—they execute inside a `--network none`, `--cap-drop ALL`, read-only Alpine Docker container with automated failure diagnosis, repair loops, and mutation testing.
- **Zero-LLM Coverage Audit:** `carrot test --all --gaps-only` parses your TS/JS AST locally and ranks untested exports in under a second.

## Example Output

```text
========================================
Carrot Code Review (DIFF)
========================================
Repository : /path/to/your-repo
Provider   : ollama (qwen2.5-coder:3b)
Files      : 3
Findings   : 1
Duration   : 2.14s
Breakdown  : medium=1

1. [MEDIUM] (bug) src/block/BlockValidator.js:32 - Block number zero is incorrectly treated as missing
   Evidence   : if (!block.number) {
   Issue      : Block number 0 evaluates to falsy in JavaScript, rejecting genesis blocks.
   Suggestion : Check for undefined or null explicitly (block.number === undefined || block.number === null).
```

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

> `apiKey`, `apiBaseUrl`, and `ollamaBaseUrl` are intentionally ignored if placed inside `.carrotrc.json`.

## Architecture & Docs

- [ROADMAP.md](./ROADMAP.md) — Milestone tracker (Phases 1–8)
- [flow.md](./flow.md) — End-to-end architecture & module flow
- [commands.md](./commands.md) — Complete CLI command reference
