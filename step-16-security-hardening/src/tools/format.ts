import { z } from "zod";

/** One result row: column name to a string, number or null (no nested data). */
export const rowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
export type Row = z.infer<typeof rowSchema>;

/**
 * A small plain-text table for the tool's text result, so a model (or a
 * person reading the Inspector) sees the answer without parsing JSON:
 *
 *   customer | city | orders | revenue
 *   Greenway Foods | Manchester | 16 | 1832.45
 */
export function formatRows(rows: Row[]): string {
  const columns = Object.keys(rows[0] ?? {});
  const lines = rows.map((row) => columns.map((c) => String(row[c] ?? "")).join(" | "));
  return [columns.join(" | "), ...lines].join("\n");
}
