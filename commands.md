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

Collects code from a target repository in one of two mutually exclusive modes (`--diff` or `--all`).

| Option | Alias | Description | Default |
|---|---|---|---|
| `--diff` | — | Review staged, unstaged, and untracked Git changes | — |
| `--all` | — | Scan and review all eligible source files in the repository | — |
| `--path <directory>` | `-p` | Target repository directory | Current working directory (`process.cwd()`) |

```powershell
# Review uncommitted Git changes in the current repo
npx tsx src/cli/index.ts review --diff

# Scan all eligible source files in the current repo
npx tsx src/cli/index.ts review --all

# Target another repository (relative or absolute path)
npx tsx src/cli/index.ts review --diff --path ../other-repo
npx tsx src/cli/index.ts review --all -p C:\path\to\repo
```

> **PowerShell tip:** When running via `npm run carrot`, PowerShell consumes `--` before forwarding arguments. Use `--%` so flags reach the CLI:
> ```powershell
> npm run carrot --% review --diff
> npm run carrot --% review --all -p C:\path\to\repo
> ```

---

## 2. Build & Run Compiled CLI

```powershell
# Compile TypeScript to dist/
npm run build

# Run the compiled CLI directly with Node.js
node dist/cli/index.js --help
node dist/cli/index.js review --diff
node dist/cli/index.js review --all
```

---

## 3. Testing & Type-Checking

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

## 4. Planned Commands (Upcoming Phases)

- `carrot review --diff` / `--all` with local Ollama AI review findings (Phases 4–5)
- `carrot review ... --format json` / terminal & JSON report export (Phase 5)
- `carrot test --file <path>` — autonomous test generation & Docker execution (Phase 7)
