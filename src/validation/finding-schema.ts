import { z } from "zod";

export const SEVERITY_ORDER = [
  "critical",
  "high",
  "medium",
  "low",
  "info"
] as const;

export const FindingSeveritySchema = z.enum(SEVERITY_ORDER);

export const FindingCategorySchema = z.enum([
  "bug",
  "security",
  "performance",
  "error-handling",
  "maintainability"
]);

export const ReviewFindingSchema = z.object({
  severity: FindingSeveritySchema,
  category: FindingCategorySchema,
  file: z.string().trim().min(1, "File path is required"),
  line: z.number().int().positive("Line number must be a positive integer"),
  title: z.string().trim().min(3, "Title is too short").max(200),
  evidence: z
    .string()
    .trim()
    .min(1, "Evidence snippet from the reviewed code is required"),
  description: z.string().trim().min(5, "Description is too short"),
  suggestion: z.string().trim().min(5, "Suggestion is too short")
});

export const ReviewResponseSchema = z.object({
  findings: z.array(ReviewFindingSchema)
});

export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;
export type FindingCategory = z.infer<typeof FindingCategorySchema>;
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;
export type ReviewResponse = z.infer<typeof ReviewResponseSchema>;
