/**
 * TaskStatus (step 14): the screen for get_report_status and
 * generate_sales_report.
 *
 * While a report run is going, it shows the step and a progress bar
 * (page N of M), and asks get_report_status again every few seconds
 * through the host, so the user watches it move without asking the model.
 * A Cancel button stops the run (cancel_sales_report). Once the report is
 * saved, it shows the report: revenue, orders, best month, top products and
 * customers. Every call goes through /mcp with the user's own token, so the
 * server checks the caller and their company as for any tool call.
 */
import { useEffect, useRef, useState } from "react";
import { callTool, Frame, money, useToolWidget } from "./shared/app";

interface Status {
  run_id: string;
  year: number;
  to_year: number;
  state: "running" | "awaiting_confirmation" | "awaiting_approval" | "published" | "refused" | "failed" | "expired" | "cancelled";
  stage: string;
  message: string | null;
  progress: { page: number; pages: number } | null;
  order_count: number | null;
  reason: string | null;
  summary: {
    revenue: number;
    orders: number;
    units: number;
    best_month: { month: string; revenue: number } | null;
    top_products: { name: string; units: number; revenue: number }[];
    top_customers: { name: string; orders: number; revenue: number }[];
  } | null;
  published_at: string | null;
}
/** generate_sales_report's fallback answers: a started run, or the size to confirm first. */
type Started = { run_id?: string; state: string; from_year?: number; to_year?: number; order_count?: number };

/** How often to ask again while the run is going (the same as the task's pollIntervalMs). */
const POLL_MS = 3_000;
const GOING: Status["state"][] = ["running", "awaiting_confirmation"];

const LABEL: Record<Status["state"], string> = {
  running: "Running",
  awaiting_confirmation: "Waiting for you to confirm the size",
  awaiting_approval: "Ready: waiting for an admin to approve",
  published: "Published",
  refused: "Not published",
  failed: "Failed",
  expired: "Expired",
  cancelled: "Cancelled",
};

export function TaskStatus() {
  const { app, isConnected, error, outcome, cancelled } = useToolWidget<{ run_id?: string }, Status | Started>("task-status");
  const [status, setStatus] = useState<Status | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // The first answer: a status (get_report_status) or a just-started run (generate_sales_report).
  const first = outcome?.ok ? outcome.data : undefined;
  const runId = status?.run_id ?? (first && "run_id" in first ? first.run_id : undefined);
  useEffect(() => {
    if (first && "stage" in first) setStatus(first as Status);
  }, [first]);

  // Ask again every few seconds while the run is going; stop once it has ended.
  useEffect(() => {
    if (!app || !runId || (status && !GOING.includes(status.state))) return;
    timer.current = setTimeout(async () => {
      const next = await callTool<Status>(app, "get_report_status", { run_id: runId });
      if (next.ok) {
        setStatus(next.data);
        setProblem(null);
      } else setProblem(next.message);
    }, status ? POLL_MS : 500);
    return () => clearTimeout(timer.current);
  }, [app, runId, status]);

  async function cancel() {
    if (!app || !runId) return;
    setBusy(true);
    const done = await callTool<{ cancelled: boolean }>(app, "cancel_sales_report", { run_id: runId });
    setBusy(false);
    if (!done.ok) return setProblem(done.message);
    const next = await callTool<Status>(app, "get_report_status", { run_id: runId });
    if (next.ok) setStatus(next.data);
  }

  // generate_sales_report's fallback asked for a size confirmation: nothing started yet.
  if (first && !("stage" in first) && first.state === "needs_confirmation") {
    return (
      <Frame title="Sales report" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
        <h1>
          Sales report {first.from_year} to {first.to_year}
        </h1>
        <p className="status">
          Not started yet: it covers {first.order_count?.toLocaleString()} orders. Confirm in the chat to build it.
        </p>
      </Frame>
    );
  }

  const years = status ? (status.to_year > status.year ? `${status.year} to ${status.to_year}` : `${status.year}`) : "";
  const pct = status?.progress ? Math.min(100, Math.round((status.progress.page / status.progress.pages) * 100)) : null;
  const ended = status && !GOING.includes(status.state);
  return (
    <Frame title="Sales report" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      {!status ? (
        <p className="status" aria-live="polite">Starting the report…</p>
      ) : (
        <>
          <h1>Sales report {years}</h1>
          <p className={`status ${status.state === "failed" || status.state === "refused" ? "error" : status.state === "published" ? "ok" : ""}`} aria-live="polite">
            {LABEL[status.state]}
            {status.state === "running" && status.message ? `: ${status.message}` : ""}
            {status.reason && ended ? `. ${status.reason}` : ""}
          </p>
          {status.state === "running" && (
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} aria-label="Report progress">
              <div className={pct === null ? "bar busy" : "bar"} style={pct === null ? undefined : { width: `${pct}%` }} />
            </div>
          )}
          {!ended && (
            <div className="row">
              <button type="button" onClick={cancel} disabled={busy}>
                {busy ? "Cancelling…" : "Cancel report"}
              </button>
            </div>
          )}
          {status.summary && <Report summary={status.summary} />}
        </>
      )}
      {problem && (
        <p className="status error" role="alert">
          {problem}
        </p>
      )}
    </Frame>
  );
}

function Report({ summary }: { summary: NonNullable<Status["summary"]> }) {
  return (
    <>
      <p className="sub">
        Revenue <strong>{money(summary.revenue)}</strong> from {summary.orders.toLocaleString()} orders ({summary.units.toLocaleString()} units)
        {summary.best_month ? `. Best month ${summary.best_month.month} (${money(summary.best_month.revenue)})` : ""}.
      </p>
      <div className="fields">
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Top products</th>
                <th className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {summary.top_products.map((p) => (
                <tr key={p.name}>
                  <td>{p.name}</td>
                  <td className="num">{money(p.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Top customers</th>
                <th className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {summary.top_customers.map((c) => (
                <tr key={c.name}>
                  <td>{c.name}</td>
                  <td className="num">{money(c.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
