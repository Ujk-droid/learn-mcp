/**
 * SalesChart: the screen for get_sales_summary.
 *
 * A bar chart of revenue per group (the library's BarChart, plain SVG). The buttons regroup
 * the same date range by month, product, category or customer, by calling
 * get_sales_summary again through the host. The numbers are also in a
 * table under "Show the numbers", for screen readers and for copying.
 */
import { useEffect, useState } from "react";
import { BarChart, type Column, DataTable } from "./lib";
import { callTool, Frame, money, useToolWidget } from "./shared/app";

type By = "month" | "product" | "category" | "customer";
const GROUPINGS: By[] = ["month", "product", "category", "customer"];
// Step 19: the chart and table now come from the widget library (./lib).
const COLUMNS = (by: By): Column[] => [
  { key: "label", label: by, format: "text" },
  { key: "orders", label: "Orders", format: "count" },
  { key: "units", label: "Units", format: "count" },
  { key: "revenue", label: "Revenue", format: "money" },
];

interface Args {
  by: By;
  from?: string;
  to?: string;
  limit?: number;
}
interface Group {
  label: string;
  orders: number;
  units: number;
  revenue: number;
}
interface Summary {
  by: By;
  from: string | null;
  to: string | null;
  groups: Group[];
  totals: { orders: number; units: number; revenue: number; groups: number };
}

export function SalesChart() {
  const { app, isConnected, error, input, outcome, cancelled } = useToolWidget<Args, Summary>("sales-chart");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState<By | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (outcome?.ok) {
      setSummary(outcome.data);
      setProblem(null);
    }
  }, [outcome]);

  async function regroup(by: By) {
    if (!app || !summary || by === summary.by) return;
    setLoading(by);
    setProblem(null);
    // Same date range and size as the model asked for; only the grouping changes.
    const args: Args = { by, ...(input?.from && { from: input.from }), ...(input?.to && { to: input.to }), ...(input?.limit && { limit: input.limit }) };
    const next = await callTool<Summary>(app, "get_sales_summary", { ...args });
    setLoading(null);
    if (!next.ok) return setProblem(next.message);
    setSummary(next.data);
  }

  return (
    <Frame title="Sales" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      {summary && (
        <>
          <h1>Sales by {summary.by}</h1>
          <p className="sub">
            {range(summary)} · {summary.totals.orders} orders · {summary.totals.units} units · revenue {money(summary.totals.revenue)}
            {summary.groups.length < summary.totals.groups && ` · top ${summary.groups.length} of ${summary.totals.groups}`}
          </p>
          <div className="tabs" role="group" aria-label="Group by">
            {GROUPINGS.map((by) => (
              <button key={by} type="button" aria-pressed={summary.by === by} disabled={loading !== null} onClick={() => regroup(by)}>
                {loading === by ? "Loading…" : by[0]!.toUpperCase() + by.slice(1)}
              </button>
            ))}
          </div>
          {summary.groups.length === 0 ? (
            <p className="status">No sales in this range.</p>
          ) : (
            <BarChart title={`Revenue by ${summary.by}`} bars={summary.groups.map((g) => ({ label: g.label, value: g.revenue }))} />
          )}
          {problem && (
            <p className="status error" role="alert">
              {problem}
            </p>
          )}
          <details>
            <summary>Show the numbers</summary>
            <DataTable columns={COLUMNS(summary.by)} rows={summary.groups.map((g) => ({ ...g }))} />
          </details>
        </>
      )}
    </Frame>
  );
}

const range = (s: Summary) => (s.from || s.to ? `${s.from ?? "the start"} to ${s.to ?? "today"}` : "All time");

