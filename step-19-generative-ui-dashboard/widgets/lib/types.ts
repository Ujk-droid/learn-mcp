/**
 * The panel contract between the server and the widget library.
 *
 * It mirrors the panel schema in src/tools/sales-dashboard.ts. Widgets never
 * import server code (ARCHITECTURE.md, rule A8), so it's written out again
 * here; tests/dashboard.test.ts checks that real results fit these shapes.
 */
export type Format = "money" | "count" | "percent" | "text";

export interface Kpi {
  label: string;
  value: number;
  format: Format;
  /** Change against the comparison period, as a fraction (0.12 = +12%); null when there's nothing to compare with. */
  change?: number | null;
}
export interface Column {
  key: string;
  label: string;
  format: Format;
}
export type Cell = string | number | null;

export type Panel =
  | { kind: "kpis"; items: Kpi[] }
  | { kind: "chart"; title: string; format: Format; bars: { label: string; value: number }[] }
  | { kind: "table"; title: string; columns: Column[]; rows: Record<string, Cell>[]; more?: number }
  | { kind: "note"; text: string };
