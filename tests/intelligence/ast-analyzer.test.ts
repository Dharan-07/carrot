import { describe, it, expect } from "vitest";
import { analyzeSourceAst } from "../../src/intelligence/ast-analyzer.js";

describe("analyzeSourceAst", () => {
  it("extracts TS imports, exports, functions, arrow functions, classes, methods, interfaces, types, and enums", () => {
    const code = [
      'import { readFile } from "node:fs/promises";',
      'import type { SourceFile } from "./types.js";',
      'import defaultHelper, * as utils from "../utils/helper.js";',
      "",
      "export interface AuthConfig {",
      "  secret: string;",
      "}",
      "",
      "export type Role = 'admin' | 'user';",
      "",
      "export enum Status {",
      "  Active = 1,",
      "  Disabled = 0",
      "}",
      "",
      "export async function authenticate(token: string): Promise<boolean> {",
      '  const msg = "function fake() { not real }";',
      "  // class CommentedOut { }",
      "  return token.length > 0;",
      "}",
      "",
      "export const verifyRole = (role: Role): boolean => {",
      "  return role === 'admin';",
      "};",
      "",
      "export class UserService {",
      "  async getUser(id: string) {",
      "    const mod = await import('./lazy.js');",
      "    return { id, mod };",
      "  }",
      "",
      "  static createDefault() {",
      "    return new UserService();",
      "  }",
      "}"
    ].join("\n");

    const analysis = analyzeSourceAst("src/auth.ts", code);

    expect(analysis.language).toBe("typescript");
    expect(analysis.lineCount).toBe(35);

    expect(analysis.imports).toEqual([
      {
        specifier: "node:fs/promises",
        kind: "static",
        importedNames: ["readFile"],
        line: 1
      },
      {
        specifier: "./types.js",
        kind: "type",
        importedNames: ["SourceFile"],
        line: 2
      },
      {
        specifier: "../utils/helper.js",
        kind: "static",
        importedNames: ["defaultHelper", "utils"],
        line: 3
      },
      {
        specifier: "./lazy.js",
        kind: "dynamic",
        importedNames: [],
        line: 28
      }
    ]);

    expect(analysis.exports).toEqual([
      "AuthConfig",
      "Role",
      "Status",
      "authenticate",
      "verifyRole",
      "UserService"
    ]);

    expect(analysis.symbols).toEqual([
      {
        name: "AuthConfig",
        kind: "interface",
        startLine: 5,
        endLine: 7,
        exported: true
      },
      {
        name: "Role",
        kind: "type",
        startLine: 9,
        endLine: 9,
        exported: true
      },
      {
        name: "Status",
        kind: "enum",
        startLine: 11,
        endLine: 14,
        exported: true
      },
      {
        name: "authenticate",
        kind: "function",
        startLine: 16,
        endLine: 20,
        exported: true
      },
      {
        name: "verifyRole",
        kind: "function",
        startLine: 22,
        endLine: 24,
        exported: true
      },
      {
        name: "UserService",
        kind: "class",
        startLine: 26,
        endLine: 35,
        exported: true
      },
      {
        name: "getUser",
        kind: "method",
        startLine: 27,
        endLine: 30,
        exported: true,
        parent: "UserService"
      },
      {
        name: "createDefault",
        kind: "method",
        startLine: 32,
        endLine: 34,
        exported: true,
        parent: "UserService"
      }
    ]);
  });

  it("extracts CommonJS require and re-exports in JavaScript files", () => {
    const js = [
      'const path = require("node:path");',
      'export { helper } from "./helper.js";',
      "function run() {",
      "  return path.join('a', 'b');",
      "}"
    ].join("\n");

    const analysis = analyzeSourceAst("src/legacy.js", js);
    expect(analysis.language).toBe("javascript");
    expect(analysis.imports).toEqual([
      { specifier: "node:path", kind: "require", importedNames: [], line: 1 },
      {
        specifier: "./helper.js",
        kind: "reexport",
        importedNames: ["helper"],
        line: 2
      }
    ]);
    expect(analysis.symbols).toEqual([
      { name: "run", kind: "function", startLine: 3, endLine: 5, exported: false }
    ]);
  });

  it("returns unsupported analysis for non-JS/TS files", () => {
    const analysis = analyzeSourceAst("README.md", "# Carrot");
    expect(analysis.language).toBe("unsupported");
    expect(analysis.symbols).toEqual([]);
    expect(analysis.imports).toEqual([]);
  });
});
