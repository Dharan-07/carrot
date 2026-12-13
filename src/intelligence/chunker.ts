import { estimateTokenCount } from "../ai/llm-provider.js";
import type { SourceFile } from "../utils/safe-file-reader.js";
import {
  analyzeSourceAst,
  type AstSymbolKind,
  type FileAstAnalysis
} from "./ast-analyzer.js";

export type ChunkKind = AstSymbolKind | "module";

export interface CodeChunk {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  kind: ChunkKind;
  symbolName?: string;
  content: string;
  tokenEstimate: number;
}

export interface ChunkingOptions {
  maxChunkTokens?: number;
  overlapLines?: number;
}

const DEFAULT_MAX_CHUNK_TOKENS = 500;
const DEFAULT_OVERLAP_LINES = 5;

function splitLargeLineBlock(
  file: string,
  lines: string[],
  startLine: number,
  kind: ChunkKind,
  symbolName: string | undefined,
  maxChunkTokens: number,
  overlapLines: number
): CodeChunk[] {
  const fullContent = lines.join("\n");
  const fullTokens = estimateTokenCount(fullContent);
  if (fullTokens <= maxChunkTokens || lines.length <= 1) {
    return [
      {
        id: `${file}:${startLine}-${startLine + lines.length - 1}`,
        file,
        startLine,
        endLine: startLine + lines.length - 1,
        kind,
        ...(symbolName ? { symbolName } : {}),
        content: fullContent,
        tokenEstimate: fullTokens
      }
    ];
  }

  const chunks: CodeChunk[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    let end = cursor;
    let tokenCount = 0;

    while (end < lines.length) {
      const nextTokens = estimateTokenCount(lines[end] + "\n");
      if (end > cursor && tokenCount + nextTokens > maxChunkTokens) {
        break;
      }
      tokenCount += nextTokens;
      end++;
    }

    const slice = lines.slice(cursor, end);
    const chunkStart = startLine + cursor;
    const chunkEnd = startLine + end - 1;
    const content = slice.join("\n");

    chunks.push({
      id: `${file}:${chunkStart}-${chunkEnd}`,
      file,
      startLine: chunkStart,
      endLine: chunkEnd,
      kind,
      ...(symbolName ? { symbolName } : {}),
      content,
      tokenEstimate: estimateTokenCount(content)
    });

    if (end >= lines.length) {
      break;
    }

    const nextCursor = Math.max(cursor + 1, end - overlapLines);
    cursor = nextCursor;
  }

  return chunks;
}

/**
 * Splits a source file into AST-aware semantic chunks (keeping functions, classes,
 * interfaces, and types cohesive whenever they fit within `maxChunkTokens`).
 */
export function chunkSourceFile(
  file: SourceFile,
  options: ChunkingOptions = {},
  precomputedAst?: FileAstAnalysis
): CodeChunk[] {
  if (!file.content.trim()) {
    return [];
  }

  const maxChunkTokens = options.maxChunkTokens ?? DEFAULT_MAX_CHUNK_TOKENS;
  const overlapLines = options.overlapLines ?? DEFAULT_OVERLAP_LINES;
  const lines = file.content.split(/\r?\n/);
  const ast = precomputedAst ?? analyzeSourceAst(file.path, file.content);

  // Use top-level symbols (skip nested class methods because the parent class spans them)
  const topSymbols = ast.symbols
    .filter((sym) => !sym.parent)
    .sort((a, b) => a.startLine - b.startLine);

  if (topSymbols.length === 0) {
    return splitLargeLineBlock(
      file.path,
      lines,
      1,
      "module",
      undefined,
      maxChunkTokens,
      overlapLines
    );
  }

  const chunks: CodeChunk[] = [];
  let lineCursor = 1;

  for (const sym of topSymbols) {
    if (sym.startLine > lineCursor) {
      const gapLines = lines.slice(lineCursor - 1, sym.startLine - 1);
      if (gapLines.some((l) => l.trim().length > 0)) {
        chunks.push(
          ...splitLargeLineBlock(
            file.path,
            gapLines,
            lineCursor,
            "module",
            undefined,
            maxChunkTokens,
            overlapLines
          )
        );
      }
    }

    const clampedStart = Math.max(1, sym.startLine);
    const clampedEnd = Math.min(lines.length, sym.endLine);
    if (clampedEnd >= clampedStart) {
      const symLines = lines.slice(clampedStart - 1, clampedEnd);
      chunks.push(
        ...splitLargeLineBlock(
          file.path,
          symLines,
          clampedStart,
          sym.kind,
          sym.name,
          maxChunkTokens,
          overlapLines
        )
      );
      lineCursor = Math.max(lineCursor, clampedEnd + 1);
    }
  }

  if (lineCursor <= lines.length) {
    const tailLines = lines.slice(lineCursor - 1);
    if (tailLines.some((l) => l.trim().length > 0)) {
      chunks.push(
        ...splitLargeLineBlock(
          file.path,
          tailLines,
          lineCursor,
          "module",
          undefined,
          maxChunkTokens,
          overlapLines
        )
      );
    }
  }

  return chunks;
}

/**
 * Chunks an entire collection of source files into semantic `CodeChunk` items.
 */
export function chunkRepositoryFiles(
  files: SourceFile[],
  options: ChunkingOptions = {},
  analyses?: Map<string, FileAstAnalysis>
): CodeChunk[] {
  const allChunks: CodeChunk[] = [];
  for (const file of files) {
    allChunks.push(
      ...chunkSourceFile(file, options, analyses?.get(file.path))
    );
  }
  return allChunks;
}
