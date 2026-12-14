import { extname } from "node:path";

export type SupportedAstLanguage = "typescript" | "javascript";

export type AstSymbolKind =
  | "function"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "enum";

export interface AstImport {
  specifier: string;
  kind: "static" | "type" | "dynamic" | "require" | "reexport";
  importedNames: string[];
  line: number;
}

export interface AstSymbol {
  name: string;
  kind: AstSymbolKind;
  startLine: number;
  endLine: number;
  exported: boolean;
  parent?: string;
}

export interface FileAstAnalysis {
  file: string;
  language: SupportedAstLanguage | "unsupported";
  lineCount: number;
  imports: AstImport[];
  exports: string[];
  symbols: AstSymbol[];
}

interface Token {
  type: "word" | "string" | "punct" | "newline";
  value: string;
  line: number;
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const JS_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs"]);

export function detectAstLanguage(
  filePath: string
): SupportedAstLanguage | "unsupported" {
  const ext = extname(filePath).toLowerCase();
  if (TS_EXTENSIONS.has(ext)) {
    return "typescript";
  }
  if (JS_EXTENSIONS.has(ext)) {
    return "javascript";
  }
  return "unsupported";
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "else",
  "do",
  "yield",
  "await",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new"
]);

function canPrecedeRegex(tokens: Token[]): boolean {
  for (let k = tokens.length - 1; k >= 0; k--) {
    const prev = tokens[k];
    if (prev.type === "newline") {
      continue;
    }
    if (prev.type === "word") {
      return REGEX_PREV_KEYWORDS.has(prev.value);
    }
    if (prev.type === "punct") {
      return prev.value !== ")" && prev.value !== "]" && prev.value !== "}";
    }
    return false;
  }
  return true;
}

/**
 * Tokenizes TS/JS source while stripping comments and preserving string/template/regex
 * literals and exact 1-based line numbers so braces inside them are ignored.
 */
function tokenizeSource(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  const len = source.length;

  const MAX_TEMPLATE_DEPTH = 64;

  const readTemplateExpression = (depth = 0): void => {
    let exprDepth = 1;
    while (i < len && exprDepth > 0) {
      const c = source[i];
      if (c === "\n") {
        line++;
        i++;
        continue;
      }
      if (c === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") {
          i++;
        }
        continue;
      }
      if (c === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
          if (source[i] === "\n") {
            line++;
          }
          i++;
        }
        i += 2;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        readQuoted(c, depth);
        continue;
      }
      if (c === "{") {
        exprDepth++;
      } else if (c === "}") {
        exprDepth--;
      }
      i++;
    }
  };

  const readQuoted = (quote: string, depth = 0): string => {
    i++; // skip opening quote
    let out = "";
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (
        quote === "`" &&
        ch === "$" &&
        source[i + 1] === "{" &&
        depth < MAX_TEMPLATE_DEPTH
      ) {
        i += 2;
        readTemplateExpression(depth + 1);
        continue;
      }
      if (ch === "\n") {
        line++;
        if (quote !== "`") {
          i++;
          break;
        }
        out += ch;
        i++;
        continue;
      }
      if (ch === quote) {
        i++;
        break;
      }
      out += ch;
      i++;
    }
    return out;
  };

  const readRegexLiteral = (): void => {
    i++; // skip opening /
    let inCharClass = false;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "\n") {
        break;
      }
      if (ch === "[") {
        inCharClass = true;
      } else if (ch === "]") {
        inCharClass = false;
      } else if (ch === "/" && !inCharClass) {
        i++;
        while (i < len && /[a-z]/i.test(source[i])) {
          i++;
        }
        break;
      }
      i++;
    }
  };

  while (i < len) {
    const ch = source[i];

    if (ch === "\r") {
      i++;
      continue;
    }

    if (ch === "\n") {
      tokens.push({ type: "newline", value: "\n", line });
      line++;
      i++;
      continue;
    }

    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }

    // Single-line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          line++;
        }
        i++;
      }
      i += 2;
      continue;
    }

    // Regex literal vs division operator
    if (ch === "/" && canPrecedeRegex(tokens)) {
      const startLine = line;
      readRegexLiteral();
      tokens.push({ type: "string", value: "<regex>", line: startLine });
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const startLine = line;
      const value = readQuoted(ch);
      tokens.push({ type: "string", value, line: startLine });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source[i])) {
        i++;
      }
      tokens.push({ type: "word", value: source.slice(start, i), line });
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      const start = i;
      i++;
      while (i < len && /[0-9a-fA-FxXoObBn._]/.test(source[i])) {
        i++;
      }
      tokens.push({ type: "word", value: source.slice(start, i), line });
      continue;
    }

    // Arrow =>
    if (ch === "=" && source[i + 1] === ">") {
      tokens.push({ type: "punct", value: "=>", line });
      i += 2;
      continue;
    }

    tokens.push({ type: "punct", value: ch, line });
    i++;
  }

  return tokens;
}

function nonNewlineIndex(tokens: Token[], from: number): number {
  let idx = from;
  while (idx < tokens.length && tokens[idx].type === "newline") {
    idx++;
  }
  return idx;
}

function findMatchingDelimiter(
  tokens: Token[],
  openIdx: number,
  openChar: string,
  closeChar: string
): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const val = tokens[i].value;
    if (tokens[i].type === "punct") {
      if (val === openChar) {
        depth++;
      } else if (val === closeChar) {
        depth--;
        if (depth === 0) {
          return i;
        }
      }
    }
  }
  return tokens.length - 1;
}

function parseImportNames(clauseTokens: Token[]): string[] {
  const names: string[] = [];
  let insideBraces = false;

  for (let i = 0; i < clauseTokens.length; i++) {
    const tok = clauseTokens[i];
    if (tok.type === "punct" && tok.value === "{") {
      insideBraces = true;
      continue;
    }
    if (tok.type === "punct" && tok.value === "}") {
      insideBraces = false;
      continue;
    }
    if (tok.type === "word") {
      if (tok.value === "type" || tok.value === "as") {
        if (tok.value === "as" && clauseTokens[i + 1]?.type === "word") {
          names.push(clauseTokens[i + 1].value);
          i++;
        }
        continue;
      }
      if (!insideBraces && tok.value === "*") {
        continue;
      }
      // If followed by `as alias`, skip original name and capture alias on next iteration
      if (clauseTokens[i + 1]?.value === "as") {
        continue;
      }
      names.push(tok.value);
    }
  }

  return Array.from(new Set(names));
}

const METHOD_SKIP_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "throw",
  "new",
  "super",
  "typeof",
  "await"
]);

function extractClassMethods(
  tokens: Token[],
  openBraceIdx: number,
  closeBraceIdx: number,
  className: string,
  exportedClass: boolean
): AstSymbol[] {
  const methods: AstSymbol[] = [];
  let braceDepth = 0;
  let i = openBraceIdx + 1;

  while (i < closeBraceIdx) {
    const tok = tokens[i];
    if (tok.type === "punct" && tok.value === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (tok.type === "punct" && tok.value === "}") {
      braceDepth--;
      i++;
      continue;
    }

    if (braceDepth !== 0) {
      i++;
      continue;
    }

    if (tok.type === "word" && !METHOD_SKIP_KEYWORDS.has(tok.value)) {
      const modifiers = new Set([
        "public",
        "private",
        "protected",
        "static",
        "async",
        "readonly",
        "override",
        "abstract",
        "get",
        "set"
      ]);
      let nameIdx = i;
      let isNonPublic = false;
      while (
        nameIdx < closeBraceIdx &&
        tokens[nameIdx].type === "word" &&
        modifiers.has(tokens[nameIdx].value) &&
        tokens[nonNewlineIndex(tokens, nameIdx + 1)]?.type === "word"
      ) {
        if (
          tokens[nameIdx].value === "private" ||
          tokens[nameIdx].value === "protected"
        ) {
          isNonPublic = true;
        }
        nameIdx = nonNewlineIndex(tokens, nameIdx + 1);
      }

      const nameTok = tokens[nameIdx];
      let nextIdx = nonNewlineIndex(tokens, nameIdx + 1);
      if (tokens[nextIdx]?.value === "<") {
        nextIdx = nonNewlineIndex(
          tokens,
          findMatchingDelimiter(tokens, nextIdx, "<", ">") + 1
        );
      }

      if (nameTok.type === "word" && tokens[nextIdx]?.value === "(") {
        const closeParen = findMatchingDelimiter(tokens, nextIdx, "(", ")");
        let bodySearch = nonNewlineIndex(tokens, closeParen + 1);
        while (
          bodySearch < closeBraceIdx &&
          tokens[bodySearch].value !== "{" &&
          tokens[bodySearch].value !== ";" &&
          tokens[bodySearch].type !== "newline"
        ) {
          bodySearch++;
        }

        if (tokens[bodySearch]?.value === "{") {
          const endBrace = findMatchingDelimiter(tokens, bodySearch, "{", "}");
          methods.push({
            name: nameTok.value,
            kind: "method",
            startLine: tok.line,
            endLine: tokens[endBrace].line,
            exported:
              exportedClass && !isNonPublic && nameTok.value !== "constructor",
            parent: className
          });
          i = endBrace + 1;
          continue;
        }
      }
    }

    i++;
  }

  return methods;
}

/**
 * Analyzes a TypeScript or JavaScript source file into imports, exports,
 * and top-level/class AST symbols with line spans.
 */
export function analyzeSourceAst(
  filePath: string,
  content: string
): FileAstAnalysis {
  const language = detectAstLanguage(filePath);
  const lineCount = content === "" ? 0 : content.split(/\r?\n/).length;

  if (language === "unsupported") {
    return {
      file: filePath,
      language,
      lineCount,
      imports: [],
      exports: [],
      symbols: []
    };
  }

  const tokens = tokenizeSource(content);
  const imports: AstImport[] = [];
  const exportsSet = new Set<string>();
  const symbols: AstSymbol[] = [];

  // Pass 1: capture dynamic import("...") and require("...") at any nesting depth
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (
      tok.type === "word" &&
      (tok.value === "require" || tok.value === "import")
    ) {
      const parenIdx = nonNewlineIndex(tokens, t + 1);
      const argIdx = nonNewlineIndex(tokens, parenIdx + 1);
      if (
        tokens[parenIdx]?.value === "(" &&
        tokens[argIdx]?.type === "string"
      ) {
        imports.push({
          specifier: tokens[argIdx].value,
          kind: tok.value === "require" ? "require" : "dynamic",
          importedNames: [],
          line: tok.line
        });
      }
    }
  }

  let braceDepth = 0;
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];

    if (tok.type === "punct") {
      if (tok.value === "{") {
        braceDepth++;
      } else if (tok.value === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      }
      i++;
      continue;
    }

    if (braceDepth !== 0 || tok.type !== "word") {
      i++;
      continue;
    }

    // Static import ... from "..." or import "..."
    if (tok.value === "import") {
      const startLine = tok.line;
      let j = nonNewlineIndex(tokens, i + 1);
      const isTypeImport = tokens[j]?.value === "type";

      if (tokens[j]?.type === "string") {
        imports.push({
          specifier: tokens[j].value,
          kind: "static",
          importedNames: [],
          line: startLine
        });
        i = j + 1;
        continue;
      }

      const clauseTokens: Token[] = [];
      while (
        j < tokens.length &&
        !(tokens[j].type === "word" && tokens[j].value === "from") &&
        tokens[j].value !== ";"
      ) {
        clauseTokens.push(tokens[j]);
        j++;
      }

      if (tokens[j]?.value === "from") {
        const specIdx = nonNewlineIndex(tokens, j + 1);
        if (tokens[specIdx]?.type === "string") {
          imports.push({
            specifier: tokens[specIdx].value,
            kind: isTypeImport ? "type" : "static",
            importedNames: parseImportNames(clauseTokens),
            line: startLine
          });
          i = specIdx + 1;
          continue;
        }
      }
    }

    // Export handling (declarations and re-exports)
    let exported = false;
    let declStartIdx = i;
    if (tok.value === "export") {
      exported = true;
      let next = nonNewlineIndex(tokens, i + 1);
      if (tokens[next]?.value === "default") {
        next = nonNewlineIndex(tokens, next + 1);
      }

      // Check for re-export: export { ... } from "..." or export * from "..."
      if (tokens[next]?.value === "{" || tokens[next]?.value === "*") {
        const clauseTokens: Token[] = [];
        let j = next;
        while (
          j < tokens.length &&
          !(tokens[j].type === "word" && tokens[j].value === "from") &&
          tokens[j].value !== ";" &&
          tokens[j].type !== "newline"
        ) {
          clauseTokens.push(tokens[j]);
          j++;
        }
        if (tokens[j]?.value === "from") {
          const specIdx = nonNewlineIndex(tokens, j + 1);
          if (tokens[specIdx]?.type === "string") {
            imports.push({
              specifier: tokens[specIdx].value,
              kind: "reexport",
              importedNames: parseImportNames(clauseTokens),
              line: tok.line
            });
            for (const name of parseImportNames(clauseTokens)) {
              exportsSet.add(name);
            }
            i = specIdx + 1;
            continue;
          }
        }
        if (tokens[next]?.value === "{") {
          for (const name of parseImportNames(clauseTokens)) {
            exportsSet.add(name);
          }
        }
      }

      declStartIdx = next;
    }

    // Skip `declare` / `abstract` / `async` modifiers before declaration keyword
    let kwIdx = declStartIdx;
    while (
      kwIdx < tokens.length &&
      tokens[kwIdx].type === "word" &&
      (tokens[kwIdx].value === "declare" ||
        tokens[kwIdx].value === "abstract" ||
        tokens[kwIdx].value === "async")
    ) {
      kwIdx = nonNewlineIndex(tokens, kwIdx + 1);
    }

    const kw = tokens[kwIdx];
    if (!kw || kw.type !== "word") {
      i++;
      continue;
    }

    const startLine = exported ? tok.line : kw.line;

    // Function declaration
    if (kw.value === "function") {
      let nameIdx = nonNewlineIndex(tokens, kwIdx + 1);
      if (tokens[nameIdx]?.value === "*") {
        nameIdx = nonNewlineIndex(tokens, nameIdx + 1);
      }
      const nameTok = tokens[nameIdx];
      const name = nameTok?.type === "word" ? nameTok.value : "default";
      let scan = nameIdx + 1;
      while (
        scan < tokens.length &&
        tokens[scan].value !== "{" &&
        tokens[scan].value !== ";"
      ) {
        scan++;
      }
      if (tokens[scan]?.value === "{") {
        const endBrace = findMatchingDelimiter(tokens, scan, "{", "}");
        symbols.push({
          name,
          kind: "function",
          startLine,
          endLine: tokens[endBrace].line,
          exported
        });
        if (exported) {
          exportsSet.add(name);
        }
        i = endBrace + 1;
        continue;
      }
    }

    // Class declaration
    if (kw.value === "class") {
      const nameIdx = nonNewlineIndex(tokens, kwIdx + 1);
      const nameTok = tokens[nameIdx];
      const name = nameTok?.type === "word" ? nameTok.value : "default";
      let scan = nameIdx + 1;
      while (scan < tokens.length && tokens[scan].value !== "{") {
        scan++;
      }
      if (tokens[scan]?.value === "{") {
        const endBrace = findMatchingDelimiter(tokens, scan, "{", "}");
        symbols.push({
          name,
          kind: "class",
          startLine,
          endLine: tokens[endBrace].line,
          exported
        });
        symbols.push(
          ...extractClassMethods(tokens, scan, endBrace, name, exported)
        );
        if (exported) {
          exportsSet.add(name);
        }
        i = endBrace + 1;
        continue;
      }
    }

    // Interface or Enum declaration
    if (kw.value === "interface" || kw.value === "enum") {
      const nameIdx = nonNewlineIndex(tokens, kwIdx + 1);
      const nameTok = tokens[nameIdx];
      if (nameTok?.type === "word") {
        let scan = nameIdx + 1;
        while (scan < tokens.length && tokens[scan].value !== "{") {
          scan++;
        }
        if (tokens[scan]?.value === "{") {
          const endBrace = findMatchingDelimiter(tokens, scan, "{", "}");
          symbols.push({
            name: nameTok.value,
            kind: kw.value,
            startLine,
            endLine: tokens[endBrace].line,
            exported
          });
          if (exported) {
            exportsSet.add(nameTok.value);
          }
          i = endBrace + 1;
          continue;
        }
      }
    }

    // Type alias declaration
    if (kw.value === "type") {
      const nameIdx = nonNewlineIndex(tokens, kwIdx + 1);
      const nameTok = tokens[nameIdx];
      const eqIdx = nonNewlineIndex(
        tokens,
        tokens[nonNewlineIndex(tokens, nameIdx + 1)]?.value === "<"
          ? findMatchingDelimiter(
              tokens,
              nonNewlineIndex(tokens, nameIdx + 1),
              "<",
              ">"
            ) + 1
          : nameIdx + 1
      );
      if (nameTok?.type === "word" && tokens[eqIdx]?.value === "=") {
        let scan = eqIdx + 1;
        let localDepth = 0;
        while (scan < tokens.length) {
          const v = tokens[scan].value;
          if (v === "{" || v === "(" || v === "[") {
            localDepth++;
          } else if (v === "}" || v === ")" || v === "]") {
            localDepth = Math.max(0, localDepth - 1);
          } else if (
            localDepth === 0 &&
            (v === ";" ||
              (tokens[scan].type === "newline" &&
                tokens[scan - 1]?.type !== "punct"))
          ) {
            break;
          }
          scan++;
        }
        const endLine = tokens[Math.min(scan, tokens.length - 1)].line;
        symbols.push({
          name: nameTok.value,
          kind: "type",
          startLine,
          endLine,
          exported
        });
        if (exported) {
          exportsSet.add(nameTok.value);
        }
        i = scan + 1;
        continue;
      }
    }

    // Top-level const/let/var arrow function or function expression
    if (kw.value === "const" || kw.value === "let" || kw.value === "var") {
      const nameIdx = nonNewlineIndex(tokens, kwIdx + 1);
      const nameTok = tokens[nameIdx];
      if (nameTok?.type === "word") {
        let scan = nameIdx + 1;
        let foundArrowOrFn = false;
        let seenEquals = false;
        let seenParamListAfterEquals = false;

        while (scan < tokens.length && tokens[scan].value !== ";") {
          const val = tokens[scan].value;
          if (val === "=" && !seenEquals) {
            seenEquals = true;
            scan++;
            continue;
          }
          if (val === "=>" || val === "function") {
            foundArrowOrFn = true;
            break;
          }
          if (val === "(") {
            if (seenEquals) {
              seenParamListAfterEquals = true;
            }
            scan = findMatchingDelimiter(tokens, scan, "(", ")") + 1;
            continue;
          }
          if (val === "{") {
            // Skip type-annotation `{ ... }` before `=` or return-type `{ ... }` after `(...):`
            if (!seenEquals || seenParamListAfterEquals) {
              scan = findMatchingDelimiter(tokens, scan, "{", "}") + 1;
              continue;
            }
            break;
          }
          scan++;
        }

        if (foundArrowOrFn) {
          while (
            scan < tokens.length &&
            tokens[scan].value !== "{" &&
            tokens[scan].value !== ";"
          ) {
            scan++;
          }
          if (tokens[scan]?.value === "{") {
            const endBrace = findMatchingDelimiter(tokens, scan, "{", "}");
            symbols.push({
              name: nameTok.value,
              kind: "function",
              startLine,
              endLine: tokens[endBrace].line,
              exported
            });
            if (exported) {
              exportsSet.add(nameTok.value);
            }
            i = endBrace + 1;
            continue;
          }
        }

        if (exported) {
          exportsSet.add(nameTok.value);
        }
      }
    }

    i++;
  }

  imports.sort((a, b) => a.line - b.line);

  return {
    file: filePath,
    language,
    lineCount,
    imports,
    exports: Array.from(exportsSet),
    symbols
  };
}
