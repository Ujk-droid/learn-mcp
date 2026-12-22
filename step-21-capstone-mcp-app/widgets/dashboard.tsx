import { useToolWidget, Frame } from "./shared/app";
import { DataTable, KpiRow } from "./lib";

interface Kpis { products: number; low_stock: number; open_pos: number; on_hand_value: number }
interface LowItem { id: number; sku: string; name: string; on_hand: number; reorder_point: number; reorder_qty: number }
interface DashboardData { kpis: Kpis; low_stock_items: LowItem[] }

export function DashboardScreen() {
  const { isConnected, error, outcome, cancelled } = useToolWidget<Record<string, never>, DashboardData>("inventory-dashboard");
  const data = outcome?.ok ? outcome.data : null;
  return (
    <Frame title="Inventory dashboard" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      {data && (
        <>
          <h1>Stock health</h1>
          <KpiRow items={[
            { label: "Products", value: data.kpis.products, format: "count" },
            { label: "Low / out", value: data.kpis.low_stock, format: "count" },
            { label: "Open POs", value: data.kpis.open_pos, format: "count" },
            { label: "On-hand value", value: data.kpis.on_hand_value, format: "money" },
          ]} />
          <DataTable
            caption="Reorder candidates"
            columns={[
              { key: "sku", label: "SKU", format: "text" },
              { key: "name", label: "Product", format: "text" },
              { key: "on_hand", label: "On hand", format: "count" },
              { key: "reorder_point", label: "Point", format: "count" },
              { key: "reorder_qty", label: "Reorder qty", format: "count" },
            ]}
            rows={data.low_stock_items.map((item) => ({ ...item }))}
          />
        </>
      )}
    </Frame>
  );
}
