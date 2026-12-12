import type { Cell, Format } from "./types";

/**
 * One way to show a value everywhere in the library, in the host's locale.
 * Money has 2 decimals and no symbol: the currency is a company setting.
 */
export function formatValue(value: Cell | undefined, format: Format): string {
  if (value === null || value === undefined) return "–";
  if (typeof value === "string" || format === "text") return String(value);
  if (format === "money") return value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (format === "percent") return `${value > 0 ? "+" : ""}${Math.round(value * 100)}%`;
  return value.toLocaleString();
}

/** Numbers line up on the right, text on the left. */
export const alignClass = (format: Format) => (format === "text" ? undefined : "num");
