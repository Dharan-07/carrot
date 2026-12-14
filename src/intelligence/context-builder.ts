import { estimateTokenCount, fitTextToContext } from "../ai/llm-provider.js";
import type { SourceFile } from "../utils/safe-file-reader.js";
import type { FileAstAnalysis } from "./ast-analyzer.js";
import { chunkRepositoryFiles } from "./chunker.js";
import {
  buildDependencyGraph,
  getRelatedFiles,
  type DependencyGraph,
  type RelatedFileMatch
} from "./dependency-graph.js";
import {
  EmbeddingRetriever,
  type RetrievedChunk
} from "./embedding-retriever.js";

export interface ContextBuilderOptions {
  targetFiles: string[];
  repositoryFiles: SourceFile[];
  queryText?: string;
  maxContextBudgetTokens?: number;
  maxDependencyDepth?: number;
  useEmbeddings?: boolean;
  topKChunks?: number;
  retriever?: EmbeddingRetriever;
}

export interface BuiltReviewContext {
  targetAnalyses: FileAstAnalysis[];
  graph: DependencyGraph;
  relatedFiles: RelatedFileMatch[];
  retrievedChunks: RetrievedChunk[];
  contextPrompt: string;
  usedEmbeddings: boolean;
}

function formatAstSummary(analysis: FileAstAnalysis): string {
  const symbolParts = analysis.symbols
    .filter((s) => !s.parent)
    .map((s) => `${s.kind} ${s.name} (L${s.startLine}-${s.endLine})`);
  const exportPart =
    analysis.exports.length > 0
      ? `exports=[${analysis.exports.join(", ")}]`
      : "exports=[]";
  return `- ${analysis.file}: ${exportPart}${symbolParts.length > 0 ? `; symbols=[${symbolParts.join(", ")}]` : ""}`;
}

function formatRelatedFileSummary(
  match: RelatedFileMatch,
  analysis: FileAstAnalysis | undefined
): string {
  const exportsText =
    analysis && analysis.exports.length > 0
      ? ` (exports: ${analysis.exports.join(", ")})`
      : "";
  const relationText =
    match.relation === "imports"
      ? `imported by ${match.via}`
      : `imports ${match.via}`;
  return `- ${match.file} [${relationText}]${exportsText}`;
}

/**
 * Builds deterministic AST + dependency-graph + optional embedding-retrieved context
 * within a strict token budget for AI code reviews.
 */
export async function buildReviewContext(
  options: ContextBuilderOptions
): Promise<BuiltReviewContext> {
  const maxBudget = options.maxContextBudgetTokens ?? 1500;
  const maxDepth = options.maxDependencyDepth ?? 1;
  const topK = options.topKChunks ?? 4;

  const graph = buildDependencyGraph(options.repositoryFiles);
  const targetSet = new Set(
    options.targetFiles.map((f) => f.replaceAll("\\", "/").replace(/^\.\//, ""))
  );

  const targetAnalyses: FileAstAnalysis[] = [];
  for (const file of targetSet) {
    const analysis = graph.analyses.get(file);
    if (analysis) {
      targetAnalyses.push(analysis);
    }
  }

  const relatedFiles = getRelatedFiles(
    graph,
    Array.from(targetSet),
    maxDepth
  );

  let retrievedChunks: RetrievedChunk[] = [];
  let usedEmbeddings = false;

  if (options.useEmbeddings && options.queryText?.trim()) {
    const retriever = options.retriever ?? new EmbeddingRetriever();
    const available = await retriever.isModelAvailable();

    if (available) {
      const candidateFiles = options.repositoryFiles.filter((f) => {
        const norm = f.path.replaceAll("\\", "/").replace(/^\.\//, "");
        return !targetSet.has(norm);
      });
      if (candidateFiles.length > 0) {
        const chunks = chunkRepositoryFiles(
          candidateFiles,
          undefined,
          graph.analyses
        );
        const indexed = await retriever.indexChunks(chunks);
        retrievedChunks = await retriever.search(options.queryText, indexed, {
          topK,
          excludeFiles: targetSet,
          minScore: 0.25
        });
        usedEmbeddings = true;
      }
    }
  }

  const sections: string[] = [];

  if (targetAnalyses.length > 0) {
    sections.push(
      "### Target File AST Structure\n" +
        targetAnalyses.map(formatAstSummary).join("\n")
    );
  }

  if (relatedFiles.length > 0) {
    sections.push(
      "### Related Repository Files (Dependencies & Callers)\n" +
        relatedFiles
          .slice(0, 12)
          .map((m) => formatRelatedFileSummary(m, graph.analyses.get(m.file)))
          .join("\n")
    );
  }

  if (retrievedChunks.length > 0) {
    const chunkLines: string[] = [];
    let currentTokens = estimateTokenCount(sections.join("\n\n"));

    for (const item of retrievedChunks) {
      const block =
        `--- ${item.chunk.file}:${item.chunk.startLine}-${item.chunk.endLine} (score=${item.score.toFixed(2)}) ---\n` +
        item.chunk.content;
      const blockTokens = estimateTokenCount(block);
      if (currentTokens + blockTokens > maxBudget) {
        break;
      }
      chunkLines.push(block);
      currentTokens += blockTokens;
    }

    if (chunkLines.length > 0) {
      sections.push(
        "### Relevant Code Snippets (Semantic Context)\n" +
          chunkLines.join("\n\n")
      );
    }
  }

  const rawPrompt = sections.join("\n\n");
  const fitted = rawPrompt
    ? fitTextToContext(rawPrompt, maxBudget + 256, 256).text
    : "";

  return {
    targetAnalyses,
    graph,
    relatedFiles,
    retrievedChunks,
    contextPrompt: fitted,
    usedEmbeddings
  };
}
