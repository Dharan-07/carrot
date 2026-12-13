import { posix } from "node:path";
import type { SourceFile } from "../utils/safe-file-reader.js";
import { analyzeSourceAst, type FileAstAnalysis } from "./ast-analyzer.js";

export interface DependencyGraph {
  analyses: Map<string, FileAstAnalysis>;
  importsByFile: Map<string, string[]>;
  importedByFile: Map<string, string[]>;
  externalDepsByFile: Map<string, string[]>;
}

export interface RelatedFileMatch {
  file: string;
  relation: "imports" | "imported-by";
  distance: number;
  via: string;
}

const RESOLVABLE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json"
];

function normalizePosix(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * Resolves a relative import specifier (including TS ESM `.js` -> `.ts` mapping)
 * against the set of known repository files.
 */
export function resolveRelativeImport(
  fromFile: string,
  specifier: string,
  knownFiles: Set<string>
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }

  const fromDir = posix.dirname(normalizePosix(fromFile));
  const joined = normalizePosix(posix.normalize(posix.join(fromDir, specifier)));

  const candidates: string[] = [joined];

  // TypeScript ESM projects write `./foo.js` for `./foo.ts`
  if (/\.(m|c)?js(x)?$/i.test(joined)) {
    const stem = joined.replace(/\.(m|c)?js(x)?$/i, "");
    candidates.push(
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.cts`,
      `${stem}.js`,
      `${stem}.jsx`
    );
  }

  for (const ext of RESOLVABLE_EXTENSIONS) {
    candidates.push(`${joined}${ext}`);
  }

  for (const ext of RESOLVABLE_EXTENSIONS) {
    candidates.push(posix.join(joined, `index${ext}`));
  }

  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Builds a bidirectional file dependency graph from source files or AST analyses.
 */
export function buildDependencyGraph(
  files: SourceFile[],
  precomputedAnalyses?: Map<string, FileAstAnalysis>
): DependencyGraph {
  const analyses = new Map<string, FileAstAnalysis>();
  const knownFiles = new Set<string>();

  for (const file of files) {
    const normalized = normalizePosix(file.path);
    knownFiles.add(normalized);
    const analysis =
      precomputedAnalyses?.get(normalized) ??
      analyzeSourceAst(normalized, file.content);
    analyses.set(normalized, analysis);
  }

  const importsByFile = new Map<string, string[]>();
  const importedByFile = new Map<string, string[]>();
  const externalDepsByFile = new Map<string, string[]>();

  for (const filePath of knownFiles) {
    importsByFile.set(filePath, []);
    importedByFile.set(filePath, []);
    externalDepsByFile.set(filePath, []);
  }

  for (const [filePath, analysis] of analyses) {
    const localTargets = new Set<string>();
    const externalTargets = new Set<string>();

    for (const imp of analysis.imports) {
      if (imp.specifier.startsWith(".")) {
        const resolved = resolveRelativeImport(
          filePath,
          imp.specifier,
          knownFiles
        );
        if (resolved && resolved !== filePath) {
          localTargets.add(resolved);
        }
      } else {
        externalTargets.add(imp.specifier);
      }
    }

    const sortedLocal = Array.from(localTargets).sort();
    importsByFile.set(filePath, sortedLocal);
    externalDepsByFile.set(filePath, Array.from(externalTargets).sort());

    for (const target of sortedLocal) {
      const callers = importedByFile.get(target);
      if (callers && !callers.includes(filePath)) {
        callers.push(filePath);
      }
    }
  }

  for (const callers of importedByFile.values()) {
    callers.sort();
  }

  return {
    analyses,
    importsByFile,
    importedByFile,
    externalDepsByFile
  };
}

/**
 * Finds related files (imports and reverse-importers) within `maxDepth` hops
 * of the seed files, excluding the seed files themselves.
 */
export function getRelatedFiles(
  graph: DependencyGraph,
  seedFiles: string[],
  maxDepth = 1
): RelatedFileMatch[] {
  const seeds = new Set(seedFiles.map(normalizePosix));
  const visited = new Set<string>(seeds);
  const results: RelatedFileMatch[] = [];
  const queue: Array<{ file: string; depth: number }> = Array.from(seeds).map(
    (file) => ({ file, depth: 0 })
  );

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) {
      continue;
    }

    const neighbors: Array<{ file: string; relation: "imports" | "imported-by" }> =
      [
        ...(graph.importsByFile.get(current.file) ?? []).map((f) => ({
          file: f,
          relation: "imports" as const
        })),
        ...(graph.importedByFile.get(current.file) ?? []).map((f) => ({
          file: f,
          relation: "imported-by" as const
        }))
      ];

    for (const neighbor of neighbors) {
      if (visited.has(neighbor.file)) {
        continue;
      }
      visited.add(neighbor.file);
      const nextDepth = current.depth + 1;
      results.push({
        file: neighbor.file,
        relation: neighbor.relation,
        distance: nextDepth,
        via: current.file
      });
      queue.push({ file: neighbor.file, depth: nextDepth });
    }
  }

  return results.sort((a, b) => {
    if (a.distance !== b.distance) {
      return a.distance - b.distance;
    }
    return a.file.localeCompare(b.file);
  });
}
