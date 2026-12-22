import { useToolWidget, Frame } from "./shared/app";
import { DataTable, KpiRow, ReportSection } from "./lib";

interface Kpis { products: number; low_stock: number; open_pos: number; on_hand_value: number }
interface LowItem { id: number; sku: string; name: string; on_hand: number; reorder_point: number; reorder_qty: number }
interface DashboardData { kpis: Kpis; low_stock_items: LowItem[] }

function StockCompareChart({ items }: { items: LowItem[] }) {
  if (items.length === 0) return <p className="status">No products to chart.</p>;

  const max = Math.max(1, ...items.flatMap((item) => [item.on_hand, item.reorder_point]));
  const labelWidth = 96;
  const valueWidth = 34;
  const chartWidth = 420;
  const barArea = chartWidth - labelWidth - valueWidth;
  const rowHeight = 34;
  const barHeight = 10;
  const gap = 4;
  const height = items.length * rowHeight + 8;
  const onHandColor = "var(--accent, #2563eb)";
  const reorderColor = "var(--color-text-warning, light-dark(#b45309, #f0b429))";

  return (
    <div className="stock-compare">
      <div className="stock-compare-legend" aria-label="Chart legend">
        <span className="stock-compare-key">
          <span className="stock-compare-swatch" style={{ background: onHandColor }} />
          On hand
        </span>
        <span className="stock-compare-key">
          <span className="stock-compare-swatch" style={{ background: reorderColor }} />
          Reorder point
        </span>
      </div>
      <svg
        className="chart stock-compare-chart"
        viewBox={`0 0 ${chartWidth} ${height}`}
        role="img"
        aria-label="On hand versus reorder point by SKU"
        style={{ width: "100%", height: "auto", display: "block" }}
      >
        {items.map((item, index) => {
          const y = index * rowHeight + 4;
          const onHandWidth = item.on_hand <= 0 ? 0 : Math.max(2, (item.on_hand / max) * barArea);
          const reorderWidth = item.reorder_point <= 0 ? 0 : Math.max(2, (item.reorder_point / max) * barArea);
          const onHandY = y + 2;
          const reorderY = onHandY + barHeight + gap;
          return (
            <g key={item.id}>
              <text x={labelWidth - 8} y={y + 16} textAnchor="end">
                {item.sku.length > 12 ? `${item.sku.slice(0, 11)}…` : item.sku}
              </text>
              <rect x={labelWidth} y={onHandY} width={onHandWidth} height={barHeight} rx={3} fill={onHandColor} />
              <text className="value" x={labelWidth + onHandWidth + 4} y={onHandY + 9}>
                {item.on_hand}
              </text>
              <rect x={labelWidth} y={reorderY} width={reorderWidth} height={barHeight} rx={3} fill={reorderColor} />
              <text className="value" x={labelWidth + reorderWidth + 4} y={reorderY + 9}>
                {item.reorder_point}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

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
          <ReportSection title="On hand vs reorder point">
            <StockCompareChart items={data.low_stock_items} />
          </ReportSection>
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
