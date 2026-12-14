# CARROT — Architecture & Phase-by-Phase Flow

> **Living Document:** This file documents the exact implementation, data flow, modules, and changes for each phase as Carrot is built incrementally.

---

## Overall System Flow (Current State — Phases 1–6 Complete)

```text
                       CARROT CLI (src/cli/index.ts)
     carrot review [--diff | --all] [--context] [--embeddings] [--format terminal|json]
                                   │
                                   ▼
                 REVIEW ORCHESTRATOR (src/core/review-orchestrator.ts)
                                   │
                 +-----------------+-----------------+
                 | --diff                            | --all
                 v                                   v
      [Phase 1: Git Changes]              [Phase 2: Full Repo Scan]
      collectGitChanges(repoPath)         scanRepository(targetPath)
                 |                                   |
                 +-----------------+-----------------+
                                   │
                                   ▼ (optional --context / --embeddings)
                 [Phase 6: Code Intelligence (src/intelligence/)]
                   ├── analyzeSourceAst() (TS/JS functions, classes, imports)
                   ├── buildDependencyGraph() (imports & reverse callers)
                   ├── chunkRepositoryFiles() (AST-boundary chunking)
                   └── EmbeddingRetriever (nomic-embed-text cosine retrieval)
                                   │
                                   ▼ (unless --collect-only)
                 [Phase 4: Dynamic AI Provider Layer]
                 resolveLLMProvider(options) (src/ai/provider-factory.ts)
                   ├── "ollama" (local-first) -> OllamaClient
                   └── "api"                  -> OpenAICompatibleClient (gemini/openai/groq/openrouter/api)
                                   │
                                   ▼
                 [Phase 5: AI Review, Validation & Reporting]
                 runCodeReview() (src/ai/review-engine.ts)
                   ├── buildDiffReviewBatches / buildFileReviewBatches (+ contextPrompt)
                   ├── provider.complete(..., format: "json")
                   └── validateAndFilterFindings() (Zod + evidence + dedupe)
                                   │
                                   ▼
                 formatTerminalReport / formatJsonReport -> stdout / --out file
```

---

## Phase 1 — Foundation and Git Integration (`Completed`)

### Purpose
Collect all uncommitted developer work from a Git repository—unstaged diffs, staged diffs, and safe contents of untracked source files—without trusting filenames or executing shell commands through a shell interpreter.

### Flow

```text
collectGitChanges(repositoryPath)                  [src/git/change-collector.ts]
   │
   ├──► getGitChanges(repositoryPath)              [src/git/diff-provider.ts]
   │       │  Runs concurrently via Promise.all + execFile("git", ...):
   │       ├── git diff --no-ext-diff --unified=3
   │       ├── git diff --cached --no-ext-diff --unified=3
   │       └── git ls-files --others --exclude-standard -z
   │       ▼
   │    Returns { unstagedDiff, stagedDiff, untrackedFiles: string[] }
   │
   └──► readUntrackedFiles(repositoryPath, untrackedFiles)  [src/git/untracked-reader.ts]
           │  Resolves repositoryRoot via realpath(repositoryPath)
           │  For each path -> readSafeSourceFile(repositoryRoot, filePath)
           ▼
        Returns UntrackedFile[] ({ path, content })
   │
   ▼
Returns CollectedGitChanges { unstagedDiff, stagedDiff, untrackedFiles }
```

### Modules & Responsibilities
- **`src/git/diff-provider.ts`**
  - Exports `GitChanges` and `getGitChanges(repositoryPath)`.
  - Uses `execFile` (never `exec`) to avoid shell injection, `--no-ext-diff` for standard unified diffs, and `-z` for NUL-delimited untracked paths.
  - Wraps Git failures (e.g., non-Git directory) in `Error("Failed to retrieve Git changes", { cause: error })`.
- **`src/git/untracked-reader.ts`**
  - Exports `UntrackedFile` (alias for `SourceFile`) and `readUntrackedFiles(repositoryPath, untrackedPaths)`.
  - Delegates per-file validation and reading to `readSafeSourceFile` in `src/utils/safe-file-reader.ts`.
- **`src/git/change-collector.ts`**
  - Exports `CollectedGitChanges` and `collectGitChanges(repositoryPath)`.
  - Composes `getGitChanges` and `readUntrackedFiles` into a single entry point for downstream orchestration.

### Tests
- `tests/git/diff-provider.test.ts` (5 tests)
- `tests/git/untracked-reader.test.ts` (5 tests)
- `tests/git/change-collector.test.ts` (4 tests)

---

## Phase 2 — Repository Scanner (`Completed`)

### Purpose
Scan an entire repository (for full-repo review mode), discovering the repository root, respecting `.gitignore` and build-directory exclusions, and safely reading eligible source files.

### Flow

```text
scanRepository(targetPath)                         [src/repository/repository-scanner.ts]
   │
   ├──► discoverRepositoryRoot(targetPath)
   │       ├── Checks stat(targetPath).isDirectory()
   │       ├── Tries: git rev-parse --show-toplevel  ──► realpath(stdout.trim())
   │       └── Fallback (non-Git): realpath(targetPath)
   │
   ├──► listCandidateFiles(rootPath)
   │       ├── Primary (Git repo):
   │       │     git ls-files --cached --others --exclude-standard -z
   │       │     (respects all .gitignore rules automatically)
   │       └── Fallback (non-Git dir):
   │             walkDirectoryFallback() via readdir + root .gitignore regex matcher
   │       │
   │       └── Filters out any path containing: node_modules, dist, build, .git
   │
   └──► For each candidate path:
           readSafeSourceFile(rootPath, filePath)  [src/utils/safe-file-reader.ts]
             1. Extension allowlist (.ts, .js, .tsx, .jsx, .json, .py, .go, .rs, .java, .sol, .md, .yaml, .yml)
             2. Path traversal check (isInsideDirectory)
             3. lstat check (regular file only, no symlinks)
             4. realpath check (no parent-directory symlink escapes)
             5. Size limit <= 1 MB (checked via lstat and readFile buffer length)
             6. Binary detection (rejects buffers containing null byte 0)
             7. Inaccessible-file try/catch (returns null to skip safely)
   │
   ▼
Sorts files by path and returns RepositoryScanResult { rootPath, files: ScannedFile[] }
```

### Modules & Changes
- **`src/utils/safe-file-reader.ts`** *(extracted shared utility)*
  - Centralized `MAX_FILE_SIZE` (`1 MB`), `ALLOWED_EXTENSIONS`, `isAllowedFile`, `isInsideDirectory`, and `readSafeSourceFile(rootDir, filePath)`.
  - Refactored `src/git/untracked-reader.ts` to use `readSafeSourceFile`, eliminating duplicate security/size/binary checks.
- **`src/repository/repository-scanner.ts`**
  - Exports `ScannedFile`, `RepositoryScanResult`, `discoverRepositoryRoot`, and `scanRepository`.
  - Uses forward-slash-normalized paths (`normalizeToPosix`) and deterministic path sorting.

### Tests
- `tests/repository/repository-scanner.test.ts` (8 tests)

---

## Phase 3 — CLI and Review Orchestration (`Completed`)

### Purpose
Provide a terminal interface (`carrot review`) powered by Commander, validate CLI flags, and route execution through a central review orchestrator that connects Phase 1 (Git changes) and Phase 2 (Repository scanner).

### Flow

```text
carrot review [--diff | --all] [--path <dir>]      [src/cli/index.ts]
   │
   ├──► resolveReviewMode({ diff, all })
   │       ├── Rejects missing flags or --diff + --all together
   │       └── Returns "diff" | "all"
   │
   └──► orchestrateReview({ mode, repositoryPath, onProgress })   [src/core/review-orchestrator.ts]
           │
           ├── mode === "diff"
           │     └── collectGitChanges(repositoryPath)            [Phase 1]
           │           └── Returns { mode: "diff", repositoryPath, changes, hasChanges }
           │
           └── mode === "all"
                 └── scanRepository(repositoryPath)               [Phase 2]
                       └── Returns { mode: "all", repositoryPath, scan, fileCount }
   │
   ▼
CLI prints progress updates and summary (or Error + exitCode = 1)
```

### Modules & Changes
- **`src/core/review-orchestrator.ts`**
  - Exports `ReviewMode`, `ReviewOptions`, `ReviewDependencies`, `ReviewResult`, and `orchestrateReview`.
  - Uses dependency injection (`deps`) so unit tests can mock input providers while integration tests run against real repositories.
- **`src/cli/index.ts`**
  - Exports `resolveReviewMode`, `createCliProgram`, and `ReviewCommandOptions` / `CliDependencies`.
  - Configures Commander (`carrot review --diff`, `--all`, `-p, --path <directory>`), progress logging, and structured error handling (`process.exitCode = 1`).
  - Guards `parseAsync(process.argv)` with `isMainModule()` so importing `createCliProgram` in tests does not auto-execute CLI parsing.
- **`package.json`**
  - Added `"bin": { "carrot": "./dist/cli/index.js" }`, `"build": "tsc"`, `"carrot": "tsx src/cli/index.ts"`, and `"test": "vitest run"`.

### Tests
- `tests/core/review-orchestrator.test.ts` (4 tests, including real Git repo integration)
- `tests/cli/cli.test.ts` (8 tests covering mode validation, `--diff`, `--all`, and error handling)

---

## Phase 4 — Dynamic AI Provider & Ollama Integration (`Completed`)

### Purpose
Provide a unified, dependency-free `LLMProvider` abstraction that supports **both local Ollama models and third-party OpenAI-compatible APIs** (OpenAI, OpenRouter, Groq, Gemini OpenAI endpoint, Together, LM Studio, vLLM), with dynamic resolution (`auto` local-first with API fallback, or explicit selection via options / environment variables).

### Flow

```text
resolveLLMProvider(options)                        [src/ai/provider-factory.ts]
   │  Reads CARROT_PROVIDER / CARROT_MODEL / OLLAMA_BASE_URL / CARROT_API_KEY / OPENAI_API_KEY
   │
   ├── mode === "ollama"  ─────────────────────────► OllamaClient.asLLMProvider()
   ├── mode === "api" | "openai" ──────────────────► OpenAICompatibleClient (label: gemini/groq/openrouter/openai/api)
   └── mode === "auto" (default, local-first)
           ├── 1. Probe OllamaClient.checkAvailability()
           │        └── available && models.length > 0 ──► OllamaClient.asLLMProvider()
           ├── 2. Else if API key / custom base URL set ─► OpenAICompatibleClient
           └── 3. Else ──► throw LLMProviderError
   │
   ▼
Unified LLMProvider interface                      [src/ai/llm-provider.ts]
   ├── checkAvailability()
   ├── selectModel(preferred?)
   └── complete({ model, messages, format, stream, onToken, maxContextTokens, ... })
           ├── Local Ollama: /api/chat (NDJSON stream or JSON)
           └── Third-party API: /chat/completions (SSE stream or JSON)
```

### Modules & Responsibilities
- **`src/ai/llm-provider.ts`**
  - Exports `LLMProvider`, `LLMProviderError`, `LLMMessage`, `LLMCompletionRequest`, `LLMCompletionResponse`, `LLMProviderAvailability`, `estimateTokenCount`, and `fitTextToContext`.
- **`src/ai/http-utils.ts`**
  - Shared `fetchWithTimeout` (timeout + external `AbortSignal` + HTTP status error handling) and `readLineStream` (chunked UTF-8 line decoder shared by Ollama NDJSON and OpenAI SSE streams).
- **`src/ai/ollama-client.ts`**
  - Defaults: `DEFAULT_OLLAMA_BASE_URL` (`http://127.0.0.1:11434`), `DEFAULT_NUM_CTX` (`4096`), `DEFAULT_TIMEOUT_MS` (`120_000`), preferring `qwen2.5-coder:3b` first for 4 GB VRAM safety.
- **`src/ai/openai-compatible-client.ts`**
  - Exports `OpenAICompatibleClient` implementing `LLMProvider` against `/models` and `/chat/completions` (`Bearer` auth, `response_format` JSON mode, SSE streaming, token usage extraction).
- **`src/ai/provider-factory.ts`**
  - Exports `createLLMProvider` (sync explicit) and `resolveLLMProvider` (async dynamic `auto` local-first with third-party API fallback).

### Local Benchmark (RTX 2050 4 GB VRAM, 16 GB RAM, `numCtx=4096`, JSON mode)
- **`qwen2.5-coder:3b`** (1.9 GB): `11.7 s` (`3.2 tok/s`, 112 prompt tokens / 37 eval tokens) — fits in 4 GB VRAM; flagged SQL injection on line 3 (`db.query(q)`).
- **`qwen2.5-coder:7b`** (4.7 GB): `33.8 s` (`1.1 tok/s`, 112 prompt tokens / 37 eval tokens) — ~3x slower due to RAM spillover; pinpointed exact SQL concatenation on line 2.

### Tests
- `tests/ai/ollama-client.test.ts` (16 tests)
- `tests/ai/openai-compatible-client.test.ts` (6 tests covering API key checks, `/models`, `/chat/completions` JSON mode, split-chunk SSE streaming, and HTTP errors)
- `tests/ai/provider-factory.test.ts` (6 tests covering sync creation, `auto` local-first selection, dynamic fallback to third-party API, and missing-provider errors)

---

## Phase 5 — AI Code Review (`Completed`)

### Purpose
Turn collected Git changes or full-repository source files into structured, evidence-backed code-review findings validated with Zod, deduplicated across context-window batches, and rendered as terminal or JSON reports.

### Flow

```text
runCodeReview(input, options)                      [src/ai/review-engine.ts]
   │
   ├──► buildDiffReviewBatches / buildFileReviewBatches  [src/ai/prompts/review-prompt.ts]
   │       └── Formats code with line numbers, extracts diff paths, chunks to maxContextTokens
   │
   ├──► For each batch:
   │       ├── provider.complete({ model, messages, format: "json", temperature: 0.1 })
   │       └── validateAndFilterFindings(content, batch.validFiles)  [src/validation/finding-validator.ts]
   │             ├── extractJsonPayload() (raw JSON, ```json fence, or brace extraction)
   │             ├── Zod ReviewFindingSchema (requires evidence, positive line, valid severity/category)
   │             ├── Drops findings referencing unreviewed/hallucinated file paths
   │             └── Repairs once on FindingValidationError via retry message
   │
   └──► Merges, deduplicates, and sorts findings by severity -> file -> line
   │
   ▼
formatTerminalReport(report) / formatJsonReport(report)  [src/output/*.ts]
```

### Modules & Responsibilities
- **`src/validation/finding-schema.ts`**
  - Defines `FindingSeveritySchema`, `FindingCategorySchema`, `ReviewFindingSchema` (requiring `evidence`), and `ReviewResponseSchema` with Zod.
- **`src/validation/finding-validator.ts`**
  - Exports `FindingValidationError`, `extractJsonPayload`, and `validateAndFilterFindings`.
  - Normalizes casing/aliases, rejects findings missing evidence or pointing to unreviewed files, deduplicates, and sorts deterministically.
- **`src/ai/prompts/review-prompt.ts`**
  - Exports `REVIEW_SYSTEM_PROMPT`, `extractFilesFromDiff`, `buildFileReviewBatches`, `buildDiffReviewBatches`, and `buildReviewMessages`.
- **`src/ai/review-engine.ts`**
  - Exports `runCodeReview` and `CodeReviewReport`, including automatic JSON repair retry when an LLM emits malformed output.
- **`src/output/terminal-reporter.ts` & `src/output/json-reporter.ts`**
  - Formats human-readable terminal summaries and structured JSON payloads (`summary.totalFindings`, `summary.bySeverity`).
- **`src/config/carrot-config.ts`, `src/core/review-orchestrator.ts`, `src/cli/interactive-prompt.ts` & `src/cli/index.ts`**
  - Wired AI review execution into `orchestrateReview` (`runAiReview: true` by default on CLI; `--collect-only` to skip AI inference), plus `--provider`, `--model`, `--api-key`, `--api-base-url`, `--num-ctx`, `--format`, and `--out`.
  - Added arrow-key (`↑/↓` + `Enter`) provider, service, and model selector (`API` / `Ollama`) via `selectMenuOption` and `promptProviderSelection`, auto-detecting API endpoint from key prefixes (`AIza`, `gsk_`, `sk-or-`, `sk-`) and fetching available API models from `/models`.
  - Added persistent user config (`~/.carrot/config.json`) via `carrot config set|show|reset` and automatic reuse/save from the interactive prompt.

### Tests
- `tests/validation/finding-validator.test.ts` (6 tests)
- `tests/ai/review-engine.test.ts` (6 tests)
- `tests/output/reporters.test.ts` (3 tests)
- Extended `tests/core/review-orchestrator.test.ts` and `tests/cli/cli.test.ts`

---

## Phase 6 — Code Intelligence (`Completed`)

### Purpose
Give the AI reviewer structural understanding of the codebase beyond raw text: TS/JS AST parsing, bidirectional file dependency mapping, AST-boundary semantic chunking, `nomic-embed-text` vector retrieval, and retrieval quality evaluation.

### Flow

```text
buildReviewContext({ targetFiles, repositoryFiles, queryText, useEmbeddings })
   │                                               [src/intelligence/context-builder.ts]
   ├──► buildDependencyGraph(repositoryFiles)      [src/intelligence/dependency-graph.ts]
   │       ├── analyzeSourceAst() per TS/JS file   [src/intelligence/ast-analyzer.ts]
   │       │     (imports, exports, functions, arrow fns, classes, methods, interfaces, types, enums)
   │       └── Resolves relative & TS ESM ".js" -> ".ts" imports
   │             ├── importsByFile   (what target depends on)
   │             └── importedByFile  (what files call/depend on target)
   │
   ├──► getRelatedFiles(graph, targetFiles, maxDepth)
   │
   └──► (if useEmbeddings && nomic-embed-text available)
           ├── chunkRepositoryFiles()              [src/intelligence/chunker.ts]
           │     (keeps functions/classes cohesive; splits oversized blocks with line overlap)
           └── EmbeddingRetriever                  [src/intelligence/embedding-retriever.ts]
                 ├── Ollama /api/embed (or /api/embeddings fallback)
                 ├── Cosine similarity search -> top-K semantic chunks
                 └── evaluateRetrievalQuality() -> Recall@K & MRR
   │
   ▼
Returns token-budgeted contextPrompt injected into runCodeReview()
```

### Modules & Responsibilities
- **`src/intelligence/ast-analyzer.ts`**: Zero-dependency comment/string-aware TS/JS tokenizer and structural AST analyzer (`analyzeSourceAst`, `detectAstLanguage`).
- **`src/intelligence/dependency-graph.ts`**: Bidirectional import/caller graph (`buildDependencyGraph`, `resolveRelativeImport`, `getRelatedFiles`).
- **`src/intelligence/chunker.ts`**: AST-boundary code chunker with overlapping line-window splitting for large blocks (`chunkSourceFile`, `chunkRepositoryFiles`).
- **`src/intelligence/embedding-retriever.ts`**: Ollama `nomic-embed-text` embedding client, cosine similarity search, and `evaluateRetrievalQuality` (Recall@K & MRR).
- **`src/intelligence/context-builder.ts`**: Combines AST summaries, dependency graph neighbors, and semantic chunks into a token-budgeted `contextPrompt` (`buildReviewContext`).

### Tests
- `tests/intelligence/ast-analyzer.test.ts` (3 tests)
- `tests/intelligence/dependency-graph.test.ts` (2 tests)
- `tests/intelligence/chunker.test.ts` (2 tests)
- `tests/intelligence/embedding-retriever.test.ts` (3 tests)
- `tests/intelligence/context-builder.test.ts` (1 test)

---

## Phase 7 — Autonomous Test Engineer (`Completed`)

### Purpose
Analyze coverage gaps in existing tests, generate syntax-validated Vitest unit tests, execute them safely inside a network-isolated Docker container (never on the host), diagnose failures, iteratively repair failing tests, and measure test strength via mutation testing.

### Flow

```text
carrot test [--file <path> | --diff | --all] [--gaps-only] [--limit N] [--write] [--run] [--mutate]
   │
   ▼
runAutonomousTestEngineer()                        [src/testing/test-evaluator.ts]
   │
   ├──► 1. findCoverageGaps(targetFile, existingTestFiles)  [src/testing/test-generator.ts]
   │       └── Uses analyzeSourceAst() to list exported functions/classes/methods
   │           missing from existing *.test.ts / *.spec.ts files
   │
   ├──► 2. generateTestsForFile() + validateTestCodeSyntax()
   │       └── Generates Vitest ESM test code & checks TS syntax via Node stripTypeScriptTypes
   │           (automatic syntax-repair retry on SyntaxError)
   │
   ├──► 3. (If --run) runTestsInDocker()           [src/testing/test-runner.ts]
   │       ├── Never runs AI-generated code on host!
   │       ├── docker run --rm --network none --cpus 1 --memory 512m --pids-limit 128
   │       │   --cap-drop ALL -v repo:/workspace:ro -v stageDir:/carrot-stage:ro
   │       └── Executes via pure-Node ESM loader + Vitest compatibility shim
   │           (stripTypeScriptTypes + node:test) so Windows hosts run inside node:22-alpine without native bindings
   │
   ├──► 4. parseVitestOutput() + diagnoseTestFailure()
   │       └── On failure: regenerateImprovedTest() and re-run up to maxRepairAttempts
   │
   └──► 5. (If --mutate && tests pass) evaluateMutationTesting()
           └── Injects deterministic mutants (===, >=, &&, return true/false) via /carrot-stage/overlay
               and computes mutationScore (killed / totalMutants)
```

### Modules & Responsibilities
- **`src/testing/test-generator.ts`**: `findCoverageGaps`, `analyzeRepositoryCoverageGaps`, `validateTestCodeSyntax` (using Node's `stripTypeScriptTypes`), `extractGeneratedTestCode`, `generateTestsForFile`, `regenerateImprovedTest`, `computeImportSpecifier`, `resolveDefaultTestPath`.
- **`src/testing/docker-vitest-shim.ts`**: `getDockerRunnerBundle` — generates the self-contained pure-Node ESM runner (`register.mjs`, `loader.mjs`, `vitest-shim.mjs`, `run.mjs`) mounted at `/carrot-stage/runner` so Vitest-style TypeScript tests execute cleanly inside `node:22-alpine` with `--network none` and zero native host/container binary conflicts.
- **`src/testing/test-runner.ts`**: `checkDockerAvailability`, `buildDockerRunArgs`, `runTestsInDocker` (strict container isolation with `--network none`, CPU/memory/PID caps, dropped capabilities, and read-only `/workspace` + `/carrot-stage` mounts).
- **`src/testing/test-evaluator.ts`**: `parseVitestOutput`, `diagnoseTestFailure`, `generateCodeMutants`, `evaluateMutationTesting`, and `runAutonomousTestEngineer`.
- **`src/cli/index.ts`**: Wired `carrot test` supporting `--file`, `--diff`, `--all`, `--gaps-only` (zero-LLM local gap audit), `--limit`, `--write`, `--out`, `--run`, `--mutate`, `--coverage`, `--format`, failure `Diagnosis` summary output, and shared provider/model resolution.

### Tests
- `tests/testing/test-generator.test.ts` (7 tests)
- `tests/testing/test-runner.test.ts` (5 tests)
- `tests/testing/test-evaluator.test.ts` (5 tests)
- Extended `tests/cli/cli.test.ts` (24 tests) and `tests/simulation/edge-cases.test.ts` (13 tests)

---

## Upcoming Phases (Pending)

- **Phase 8 — Hardening and Release**
