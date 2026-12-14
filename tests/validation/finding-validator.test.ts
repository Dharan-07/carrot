import { describe, it, expect } from "vitest";
import {
  FindingValidationError,
  extractJsonPayload,
  validateAndFilterFindings
} from "../../src/validation/finding-validator.js";

describe("extractJsonPayload", () => {
  it("parses raw JSON, fenced JSON blocks, and prose-wrapped JSON", () => {
    expect(extractJsonPayload('{"findings":[]}')).toEqual({ findings: [] });
    expect(
      extractJsonPayload('Here is the review:\n```json\n{"findings":[]}\n```')
    ).toEqual({ findings: [] });
    expect(
      extractJsonPayload('Result: {"findings": []} Hope that helps.')
    ).toEqual({ findings: [] });
  });

  it("throws FindingValidationError on empty or non-JSON text", () => {
    expect(() => extractJsonPayload("   ")).toThrow(FindingValidationError);
    expect(() => extractJsonPayload("No issues found.")).toThrow(
      FindingValidationError
    );
  });
});

describe("validateAndFilterFindings", () => {
  it("normalizes casing, paths, numeric strings, and sorts by severity", () => {
    const raw = JSON.stringify({
      findings: [
        {
          severity: "LOW",
          category: "perf",
          file: ".\\src\\utils\\loop.ts",
          line: "15",
          title: "Repeated array scan",
          evidence: "items.find((x) => x.id === id)",
          description: "Linear lookup inside loop causes O(n^2) behavior.",
          suggestion: "Index items into a Map before looping."
        },
        {
          severity: "High",
          category: "security",
          file: "src/auth.ts",
          line: 42,
          title: "Missing authorization check",
          evidence: "await deleteUser(req.params.id);",
          description: "Sensitive operation lacks an authorization check.",
          suggestion: "Validate the user's permissions before execution."
        }
      ]
    });

    const result = validateAndFilterFindings(raw, [
      "src/utils/loop.ts",
      "src/auth.ts"
    ]);

    expect(result.droppedCount).toBe(0);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].severity).toBe("high");
    expect(result.findings[0].file).toBe("src/auth.ts");
    expect(result.findings[1]).toMatchObject({
      severity: "low",
      category: "performance",
      file: "src/utils/loop.ts",
      line: 15
    });
  });

  it("drops findings missing evidence, with invalid fields, or hallucinated files", () => {
    const raw = JSON.stringify({
      findings: [
        {
          severity: "high",
          category: "bug",
          file: "src/app.ts",
          line: 10,
          title: "Missing evidence field",
          evidence: "",
          description: "Empty evidence should be rejected.",
          suggestion: "Provide an evidence snippet."
        },
        {
          severity: "medium",
          category: "bug",
          file: "src/hallucinated.ts",
          line: 3,
          title: "Invented file",
          evidence: "foo()",
          description: "This file was never part of the review input.",
          suggestion: "Remove this finding."
        },
        {
          severity: "medium",
          category: "bug",
          file: "src/app.ts",
          line: 20,
          title: "Valid bug finding",
          evidence: "const x = obj.prop;",
          description: "obj may be undefined when config is omitted.",
          suggestion: "Use optional chaining obj?.prop."
        }
      ]
    });

    const result = validateAndFilterFindings(raw, ["src/app.ts"]);

    expect(result.droppedCount).toBe(2);
    expect(result.warnings).toHaveLength(2);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].title).toBe("Valid bug finding");
  });

  it("deduplicates findings on the same file, line, and category keeping highest severity", () => {
    const raw = JSON.stringify({
      findings: [
        {
          severity: "low",
          category: "security",
          file: "src/db.ts",
          line: 8,
          title: "Weak query construction",
          evidence: 'const q = "SELECT " + id;',
          description: "String concatenation in SQL query.",
          suggestion: "Use parameterized queries."
        },
        {
          severity: "critical",
          category: "security",
          file: "src/db.ts",
          line: 8,
          title: "SQL Injection vulnerability",
          evidence: 'const q = "SELECT " + id;',
          description: "Direct user input concatenated into SQL query.",
          suggestion: "Bind id as a query parameter."
        }
      ]
    });

    const result = validateAndFilterFindings(raw, ["src/db.ts"]);

    expect(result.droppedCount).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].severity).toBe("critical");
    expect(result.findings[0].title).toBe("SQL Injection vulnerability");
  });

  it("throws FindingValidationError when JSON does not have a findings array", () => {
    expect(() => validateAndFilterFindings('{"issues": []}')).toThrow(
      'Model JSON must be an object with a "findings" array'
    );
  });

  it("normalizes common field synonyms (path, code, explanation, fix)", () => {
    const raw = JSON.stringify({
      findings: [
        {
          severity: "high",
          category: "security",
          path: "src/db.ts",
          line: 2,
          title: "SQL injection",
          code: 'db.query("SELECT * " + id)',
          explanation: "Concatenated input allows SQL injection.",
          fix: "Use parameterized queries instead."
        }
      ]
    });

    const result = validateAndFilterFindings(raw, ["src/db.ts"]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      file: "src/db.ts",
      evidence: 'db.query("SELECT * " + id)',
      description: "Concatenated input allows SQL injection.",
      suggestion: "Use parameterized queries instead."
    });
  });

  it("handles empty object {} and single unwrapped finding objects from small models", () => {
    expect(validateAndFilterFindings("{}", ["src/a.ts"]).findings).toEqual([]);

    const singleResult = validateAndFilterFindings(
      JSON.stringify({
        severity: "low",
        category: "maintainability",
        file: "src/a.ts",
        line: 3,
        title: "Single finding",
        evidence: "let y;",
        description: "Unused variable declared here.",
        suggestion: "Remove the unused variable."
      }),
      ["src/a.ts"]
    );
    expect(singleResult.findings).toHaveLength(1);
  });
});
