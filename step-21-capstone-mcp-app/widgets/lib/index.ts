/**
 * Stockroom Inventory's widget library. Small pieces with consistent props
 * (a title, the data, a Format), all themed by the host through the CSS
 * variables in shared/styles.css:
 *
 *   KpiCard / KpiRow   headline numbers, with a change
 *   BarChart           stock value or count per label
 *   DataTable          rows under typed columns
 *   ReportSection      a titled block; ReportNote, a line of text
 *   PanelView          draws any panel the server sends
 *
 * The form piece is the reorder form (../reorder-form.tsx), and purchase
 * orders have their own card (../po-card.tsx).
 */
export { BarChart } from "./bar-chart";
export { DataTable } from "./data-table";
export { formatValue } from "./format";
export { KpiCard, KpiRow } from "./kpi-card";
export { PanelView } from "./panel-view";
export { ReportNote, ReportSection } from "./report-section";
export type { Cell, Column, Format, Kpi, Panel } from "./types";
