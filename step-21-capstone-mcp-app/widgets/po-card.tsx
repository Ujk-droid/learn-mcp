import { useState } from "react";
import { callTool, useToolWidget, Frame, type Outcome } from "./shared/app";
import { DataTable } from "./lib";

interface Line { sku: string; name: string; quantity: number; unit_cost: number }
interface Po { id: number; po_number: string; status: string; supplier_name: string; note: string; total: number; lines: Line[] }
interface Data { purchase_order: Po }
interface Input { purchase_order_id?: number }

export function PoCard() {
  const { app, isConnected, error, outcome, cancelled } = useToolWidget<Input, Data>("po-card");
  const [result, setResult] = useState<Outcome<unknown> | null>(null);
  const po = outcome?.ok ? outcome.data.purchase_order : null;
  const act = async (name: string, args: Record<string, unknown>) => {
    if (!app || !po) return;
    setResult(await callTool(app, name, args));
  };
  return (
    <Frame title="Purchase order" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      {po && (
        <>
          <h1>{po.po_number}</h1>
          <p className="sub">{po.supplier_name} · status: {po.status} · total {po.total.toFixed(2)}</p>
          <DataTable caption="Lines" columns={[
            { key: "sku", label: "SKU", format: "text" },
            { key: "name", label: "Product", format: "text" },
            { key: "quantity", label: "Qty", format: "count" },
            { key: "unit_cost", label: "Unit cost", format: "text" },
          ]} rows={po.lines.map((line) => ({ ...line }))} />
          {po.status === "draft" && <button onClick={() => act("approve_purchase_order", { purchase_order_id: po.id })}>Approve (manager)</button>}
          {po.status === "approved" && <button onClick={() => act("send_purchase_order", { purchase_order_id: po.id })}>Send (manager)</button>}
          {result && (result.ok ? <p className="status">Done.</p> : <p className="status error">{result.message}</p>)}
        </>
      )}
    </Frame>
  );
}
