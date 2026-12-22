import { BarChart } from "./bar-chart";
import { DataTable } from "./data-table";
import { KpiRow } from "./kpi-card";
import { ReportNote, ReportSection } from "./report-section";
import type { Panel } from "./types";

/**
 * PanelView: draws any panel the server sends. The server decides WHICH
 * panels make up a screen (from the user's intent); this decides only how
 * each kind looks. A new kind is added here and in the server's schema.
 */
export function PanelView({ panel }: { panel: Panel }) {
  switch (panel.kind) {
    case "kpis":
      return <KpiRow items={panel.items} />;
    case "chart":
      return (
        <ReportSection title={panel.title}>
          <BarChart title={panel.title} bars={panel.bars} format={panel.format} />
        </ReportSection>
      );
    case "table":
      return (
        <ReportSection title={panel.title}>
          <DataTable columns={panel.columns} rows={panel.rows} caption={panel.title} more={panel.more} />
        </ReportSection>
      );
    case "note":
      return <ReportNote text={panel.text} />;
  }
}
