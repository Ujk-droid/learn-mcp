/**
 * Dashboard: the screen for show_sales_dashboard (step 19).
 *
 * The model picked a view from what the user asked, and the server answered
 * with panels. This screen draws those panels with the widget library, in
 * the order they came. The buttons switch to another view of the SAME
 * period by calling show_sales_dashboard again through the host, which
 * checks the user and the company exactly as for the model's own call.
 */
import { useEffect, useState } from "react";
import { PanelView, type Panel } from "./lib";
import { callTool, Frame, useToolWidget } from "./shared/app";

type View = "overview" | "compare" | "trend" | "products" | "customers" | "categories";
const VIEWS: { view: View; label: string }[] = [
  { view: "overview", label: "Overview" },
  { view: "compare", label: "Compare" },
  { view: "trend", label: "Trend" },
  { view: "products", label: "Products" },
  { view: "customers", label: "Customers" },
  { view: "categories", label: "Categories" },
];

interface Args {
  view: View;
  from?: string;
  to?: string;
  compare_from?: string;
  compare_to?: string;
  top?: number;
}
type Range = { from: string | null; to: string | null };
interface Dashboard {
  view: View;
  title: string;
  period: Range;
  comparedWith: Range | null;
  panels: Panel[];
}

const shown = (r: Range) => (r.from || r.to ? `${r.from ?? "the start"} to ${r.to ?? "today"}` : "All time");

export function DashboardScreen() {
  const { app, isConnected, error, input, outcome, cancelled } = useToolWidget<Args, Dashboard>("dashboard");
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState<View | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (outcome?.ok) {
      setDashboard(outcome.data);
      setProblem(null);
    }
  }, [outcome]);

  async function switchTo(view: View) {
    if (!app || !dashboard || view === dashboard.view) return;
    // Compare needs a bounded period; without one, say so instead of failing.
    if (view === "compare" && (!dashboard.period.from || !dashboard.period.to)) {
      setProblem("Compare needs a period with a start and an end. Ask in the chat, for example: compare this month with last month.");
      return;
    }
    setLoading(view);
    setProblem(null);
    const args: Args = {
      view,
      ...(dashboard.period.from && { from: dashboard.period.from }),
      ...(dashboard.period.to && { to: dashboard.period.to }),
      ...(input?.top && { top: input.top }),
    };
    const next = await callTool<Dashboard>(app, "show_sales_dashboard", { ...args });
    setLoading(null);
    if (!next.ok) return setProblem(next.message);
    setDashboard(next.data);
  }

  return (
    <Frame title="Sales dashboard" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      {dashboard && (
        <>
          <h1>{dashboard.title}</h1>
          <p className="sub">
            {shown(dashboard.period)}
            {dashboard.comparedWith && ` compared with ${shown(dashboard.comparedWith)}`}
          </p>
          <div className="tabs" role="group" aria-label="View">
            {VIEWS.map(({ view, label }) => (
              <button key={view} type="button" aria-pressed={dashboard.view === view} disabled={loading !== null} onClick={() => switchTo(view)}>
                {loading === view ? "Loading…" : label}
              </button>
            ))}
          </div>
          {problem && (
            <p className="status error" role="alert">
              {problem}
            </p>
          )}
          {dashboard.panels.map((panel, i) => (
            <PanelView key={`${dashboard.view}-${i}`} panel={panel} />
          ))}
        </>
      )}
    </Frame>
  );
}
