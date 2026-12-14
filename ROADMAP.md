# CARROT — Technical Roadmap

**Local AI Code Reviewer & Autonomous Test Engineer**

---

## Phase 1 — Foundation and Git Integration

**Objective:** Build a reliable input collection layer.

- [x] Initialize TypeScript project.
- [x] Configure TypeScript.
- [x] Configure Vitest.
- [x] Create Git diff provider.
- [x] Collect staged changes.
- [x] Collect unstaged changes.
- [x] Detect untracked files.
- [x] Read supported untracked files.
- [x] Add file-size limits.
- [x] Reject binary files.
- [x] Add path traversal protections.
- [x] Write unit tests for Git provider.
- [x] Write unit tests for untracked reader.
- [x] Create unified change collector.
- [x] Add integration tests for change collector.

**Status:** Completed.

---

## Phase 2 — Repository Scanner

**Objective:** Allow Carrot to understand an entire repository.

- [x] Discover repository root.
- [x] Recursively scan source files.
- [x] Ignore `node_modules`, `dist`, `build` and `.git`.
- [x] Respect `.gitignore`.
- [x] Filter supported extensions.
- [x] Add file-size limits.
- [x] Detect binary files.
- [x] Handle inaccessible files.
- [x] Add scanner tests.

**Status:** Completed.

**Expected output:** A collection of eligible source files and their contents.

---

## Phase 3 — CLI and Review Orchestration

**Objective:** Make Carrot usable through terminal commands.

- [x] Configure Commander.
- [x] Implement `carrot review --diff`.
- [x] Implement `carrot review --all`.
- [x] Validate command arguments.
- [x] Implement review orchestrator.
- [x] Connect Git provider.
- [x] Connect repository scanner.
- [x] Add terminal progress and error messages.

**Status:** Completed.

---

## Phase 4 — AI Provider & Ollama Integration

**Objective:** Connect Carrot dynamically to local LLM inference (Ollama) or third-party OpenAI-compatible APIs.

- [x] Understand Ollama API.
- [x] Implement Ollama HTTP client.
- [x] Check Ollama availability.
- [x] Select models dynamically.
- [x] Send code-review prompts.
- [x] Handle responses and errors.
- [x] Implement streaming.
- [x] Handle context-window limits.
- [x] Benchmark 3B vs 7B models.
- [x] Abstract unified `LLMProvider` interface & shared HTTP/stream utilities.
- [x] Implement third-party OpenAI-compatible API client (OpenAI, OpenRouter, Groq, Gemini OpenAI endpoint, etc.).
- [x] Implement dynamic provider resolver (`auto` local-first with API fallback, or explicit `ollama` / `api`).

**Status:** Completed.

---

## Phase 5 — AI Code Review

**Objective:** Produce structured, useful code-review findings.

- [x] Design review prompts.
- [x] Define finding schema with Zod.
- [x] Validate model output.
- [x] Detect bugs and logical issues.
- [x] Detect common security issues.
- [x] Detect performance problems.
- [x] Include file and line references.
- [x] Add evidence requirements.
- [x] Reduce duplicate and false-positive findings.
- [x] Generate terminal and JSON reports.

**Status:** Completed (MVP pipeline ready).

---

## Phase 6 — Code Intelligence

**Objective:** Improve the model's understanding of the codebase.

- [x] Learn AST fundamentals.
- [x] Parse TypeScript and JavaScript.
- [x] Extract functions and classes.
- [x] Extract imports and dependencies.
- [x] Build file relationship information.
- [x] Build relevant code context.
- [x] Implement chunking.
- [x] Add embedding-based retrieval using `nomic-embed-text`.
- [x] Evaluate retrieval quality.

**Status:** Completed.

---

## Phase 7 — Autonomous Test Engineer

**Objective:** Allow Carrot to generate and validate tests.

- [x] Analyze existing test files.
- [x] Identify untested functions.
- [x] Generate unit tests.
- [x] Validate generated test syntax.
- [x] Execute tests in Docker isolation.
- [x] Collect test output.
- [x] Diagnose failed tests.
- [x] Generate improved tests.
- [x] Measure coverage.
- [x] Explore mutation testing.

**Status:** Completed.

---

## Phase 8 — Hardening and Release

**Objective:** Make Carrot dependable as a developer tool and publish it as an npm CLI package.

- [x] Add user configuration management (`~/.carrot/config.json` + `carrot config`).
- [x] Add project-level configuration support (`.carrotrc.json`, secrets ignored).
- [x] Add structured logging (`src/utils/logger.ts` with `CARROT_LOG_LEVEL` & secret masking).
- [x] Improve performance and memory usage (low-load batching & pure-Node Alpine Docker runner).
- [x] Add cancellation and timeout handling (`--timeout`, `SIGINT` cleanup).
- [x] Add security tests (`tests/hardening/security.test.ts`).
- [x] Add evaluation datasets (`tests/hardening/benchmark.test.ts`).
- [x] Benchmark review quality (offline grounded/dedup/hallucination benchmark).
- [x] Write documentation (`README.md`, `LICENSE`).
- [ ] Package and publish CLI to npm:
  - [ ] Choose unique/scoped npm package name (e.g. `@<handle>/carrot` with `publishConfig.access: "public"`, keeping `"bin": { "carrot": "./dist/cli/index.js" }`).
  - [x] Add `"files": ["dist", "README.md", "LICENSE"]` whitelist in `package.json` so source/tests/scratch files are excluded.
  - [x] Add `"engines": { "node": ">=22.12.0" }` and `"prepublishOnly": "npm run build && npm test"`.
  - [x] Fill package metadata (`description`, `keywords`, `license`, `publishConfig`).
  - [x] Read CLI `--version` dynamically from `package.json` instead of hardcoding.
  - [x] Verify tarball contents with `npm pack --dry-run` before `npm publish`.
- [ ] Create GitHub release.

---

## MVP Definition

A developer should be able to:

1. Run Carrot against a Git repository.
2. Choose between changed files and the entire repository.
3. Send relevant code to a local Ollama model.
4. Receive structured findings.
5. See severity, file path, line number, explanation and suggested fix.
6. Export a JSON report.

### MVP completion criteria

- Git changes are collected correctly.
- Repository scanning works.
- Ollama integration works reliably.
- Findings are validated.
- Invalid model responses are handled.
- Tests cover the main pipeline.
- The application runs without requiring a cloud AI API.

**AI test generation and execution are post-MVP capabilities.**
