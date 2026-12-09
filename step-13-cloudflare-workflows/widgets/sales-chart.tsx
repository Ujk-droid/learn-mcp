/**
 * SalesChart: the screen for get_sales_summary.
 *
 * A bar chart of revenue per group, drawn as plain SVG (no chart library,
 * so the bundle stays small and nothing is fetched). The buttons regroup
 * the same date range by month, product, category or customer, by calling
 * get_sales_summary again through the host. The numbers are also in a
 * table under "Show the numbers", for screen readers and for copying.
 */
import { useEffect, useState } from "react";
import { callTool, Frame, money, useToolWidget } from "./shared/app";

type By = "month" | "product" | "category" | "customer";
const GROUPINGS: By[] = ["month", "product", "category", "customer"];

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
          {summary.groups.length === 0 ? <p className="status">No sales in this range.</p> : <Bars groups={summary.groups} />}
          {problem && (
            <p className="status error" role="alert">
              {problem}
            </p>
          )}
          <details>
            <summary>Show the numbers</summary>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{summary.by}</th>
                    <th scope="col" className="num">Orders</th>
                    <th scope="col" className="num">Units</th>
                    <th scope="col" className="num">Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.groups.map((g) => (
                    <tr key={g.label}>
                      <td>{g.label}</td>
                      <td className="num">{g.orders}</td>
                      <td className="num">{g.units}</td>
                      <td className="num">{money(g.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </Frame>
  );
}

/** Horizontal bars: long product and customer names stay readable at chat width. */
function Bars({ groups }: { groups: Group[] }) {
  const max = Math.max(...groups.map((g) => g.revenue), 1);
  const row = 24;
  const labelWidth = 170;
  const width = 600;
  const barSpace = width - labelWidth - 90;
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${groups.length * row + 4}`} role="img" aria-label={`Revenue by group, highest ${money(max)}`}>
      {groups.map((g, i) => {
        const y = i * row + 2;
        const w = Math.max(2, (g.revenue / max) * barSpace);
        return (
          <g key={g.label}>
            <text x={labelWidth - 8} y={y + 15} textAnchor="end">
              {g.label.length > 24 ? `${g.label.slice(0, 23)}…` : g.label}
            </text>
            <rect className="bar" x={labelWidth} y={y + 3} width={w} height={row - 8} rx={3} />
            <text className="value" x={labelWidth + w + 6} y={y + 15}>
              {money(g.revenue)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

const range = (s: Summary) => (s.from || s.to ? `${s.from ?? "the start"} to ${s.to ?? "today"}` : "All time");

