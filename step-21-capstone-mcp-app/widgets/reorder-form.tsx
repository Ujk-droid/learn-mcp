import { useState } from "react";
import { callTool, useToolWidget, Frame, type Outcome } from "./shared/app";

interface Product { id: number; sku: string; name: string; unit: string; on_hand: number; reorder_point: number; reorder_qty: number }
interface Input { product_id?: number; quantity?: number }
interface Data { product: Product; movements: unknown[] }

export function ReorderForm() {
  const { app, isConnected, error, outcome, cancelled, input } = useToolWidget<Input, Data>("reorder-form");
  const [qty, setQty] = useState<string>("");
  const [reason, setReason] = useState("Reorder to replenish stock");
  const [result, setResult] = useState<Outcome<unknown> | null>(null);
  const product = outcome?.ok ? outcome.data.product : null;
  const suggested = product ? (qty || String(Math.max(product.reorder_qty, product.reorder_point - product.on_hand + 1))) : "";
  return (
    <Frame title="Reorder form" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      {product && (
        <>
          <h1>Reorder {product.sku}</h1>
          <p className="sub">{product.name} · on hand {product.on_hand} {product.unit} · reorder point {product.reorder_point}</p>
          <label>Quantity <input type="number" min={1} value={suggested} onChange={(e) => setQty(e.target.value)} /></label>
          <label>Reason <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} /></label>
          <button disabled={!app || Number(suggested) < 1} onClick={async () => {
            if (!app) return;
            setResult(await callTool(app, "record_stock_movement", { product_id: product.id, movement_type: "in", quantity: Number(suggested), reason }));
          }}>Record receipt</button>
          {result && (result.ok ? <p className="status">Recorded.</p> : <p className="status error">{result.message}</p>)}
          {input?.product_id === undefined && <p className="note">Ask in the chat for a product's stock level to open this form for it.</p>}
        </>
      )}
    </Frame>
  );
}
