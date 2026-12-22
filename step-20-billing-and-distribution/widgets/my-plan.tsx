/**
 * MyPlan: the screen for get_my_plan (step 20).
 *
 * The company's plan, this month's usage as a bar, and the other plans.
 * There is NO checkout here and no payment link: upgrading happens through
 * the upgrade_plan tool, which opens Stripe outside the chat. When an
 * upgrade is possible, the screen only says how to ask for it.
 */
import { useEffect, useState } from "react";
import { DataTable, KpiRow } from "./lib";
import { Frame, useToolWidget } from "./shared/app";

interface PlanOut {
  plan_id: string;
  name: string;
  monthly_calls: number;
  background_work: boolean;
  price_monthly: number;
}
interface MyPlan {
  plan: PlanOut;
  status: "active" | "canceled" | "default";
  month: string;
  used: number;
  remaining: number;
  resets_on: string;
  plans: PlanOut[];
  can_upgrade: boolean;
}

export function MyPlanScreen() {
  const { isConnected, error, outcome, cancelled } = useToolWidget<Record<string, never>, MyPlan>("my-plan");
  const [data, setData] = useState<MyPlan | null>(null);
  useEffect(() => {
    if (outcome?.ok) setData(outcome.data);
  }, [outcome]);

  const share = data ? Math.min(100, Math.round((data.used / data.plan.monthly_calls) * 100)) : 0;
  return (
    <Frame title="Plan and usage" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      {data && (
        <>
          <h1>
            {data.plan.name} plan{data.status === "canceled" ? " (cancelled)" : ""}
          </h1>
          <p className="sub">
            {data.month} · the count starts again on {data.resets_on}
          </p>
          <KpiRow
            items={[
              { label: "Used", value: data.used, format: "count" },
              { label: "Limit", value: data.plan.monthly_calls, format: "count" },
              { label: "Left", value: data.remaining, format: "count" },
            ]}
          />
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share} aria-label="Share of the monthly limit used">
            <div className={`bar${share >= 90 ? " warn" : ""}`} style={{ width: `${share}%` }} />
          </div>
          <DataTable
            caption="Plans"
            columns={[
              { key: "name", label: "Plan", format: "text" },
              { key: "monthly_calls", label: "Tool calls a month", format: "count" },
              { key: "background", label: "Imports and reports", format: "text" },
              { key: "price_monthly", label: "Price a month", format: "money" },
            ]}
            rows={data.plans.map((p) => ({ name: p.plan_id === data.plan.plan_id ? `${p.name} (yours)` : p.name, monthly_calls: p.monthly_calls, background: p.background_work ? "Yes" : "No", price_monthly: p.price_monthly }))}
          />
          {data.can_upgrade && <p className="note">To upgrade, ask in the chat: "upgrade our plan". Payment happens on Stripe's page, never here.</p>}
        </>
      )}
    </Frame>
  );
}
