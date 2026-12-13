# CARROT — Architecture & Phase-by-Phase Flow

> **Living Document:** This file documents the exact implementation, data flow, modules, and changes for each phase as Carrot is built incrementally.

---

## Overall System Flow (Current State)

```text
                       CARROT CLI (src/cli/index.ts)
                      carrot review --diff | --all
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
                                   |
                                   v
                   src/utils/safe-file-reader.ts
                   (shared security & size/binary checks)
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

## Upcoming Phases (Pending)

- **Phase 4 — Ollama Integration** (`src/ai/ollama-client.ts`)
- **Phase 5 — AI Code Review** (`src/ai/review-engine.ts`, `src/validation/`, `src/output/`)
- **Phase 6 — Code Intelligence** (`src/intelligence/`)
- **Phase 7 — Autonomous Test Engineer** (`src/testing/`)
- **Phase 8 — Hardening and Release**
