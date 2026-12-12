import { formatValue } from "./format";
import type { Kpi } from "./types";

/**
 * KpiCard: one headline number, with its change against the comparison
 * period when there is one. The arrow and the words say up or down, so the
 * meaning never depends on colour alone.
 */
export function KpiCard({ kpi }: { kpi: Kpi }) {
  const { change } = kpi;
  const direction = change == null ? null : change > 0 ? "up" : change < 0 ? "down" : "flat";
  return (
    <div className="kpi">
      <div className="kpi-label">{kpi.label}</div>
      <div className="kpi-value">{formatValue(kpi.value, kpi.format)}</div>
      {direction && (
        <div className={`kpi-change ${direction}`}>
          {direction === "up" ? "▲" : direction === "down" ? "▼" : "■"} {formatValue(change!, "percent")}
          <span className="visually-hidden"> {direction === "flat" ? "no change" : direction}</span>
        </div>
      )}
      {change === null && <div className="kpi-change">no earlier value</div>}
    </div>
  );
}

/** A row of KPI cards that wraps at chat width. */
export function KpiRow({ items }: { items: Kpi[] }) {
  return (
    <div className="kpis">
      {items.map((k) => (
        <KpiCard key={k.label} kpi={k} />
      ))}
    </div>
  );
}
