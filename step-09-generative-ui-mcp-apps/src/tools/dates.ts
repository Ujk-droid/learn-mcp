import { z } from "zod";

/**
 * Dates as tools take them: 'YYYY-MM-DD', a real calendar day. Postgres
 * compares them as dates (`$2::date`), so a string that only LOOKS like a
 * date (2026-02-30) is refused here, with a message the model can fix.
 */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD, e.g. 2026-03-01.")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) && value >= "2000-01-01";
  }, "Not a real calendar date from 2000 on.");

/** Today's date in UTC, as 'YYYY-MM-DD'. */
export const todayUtc = (): string => new Date().toISOString().slice(0, 10);

/**
 * Escapes a user's search text for ILIKE, so `%` and `_` are matched as
 * themselves instead of acting as wildcards. Backslash is ILIKE's default escape.
 */
export const likePattern = (text: string): string => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
