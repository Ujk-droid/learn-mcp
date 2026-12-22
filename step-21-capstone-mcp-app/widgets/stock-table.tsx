import { useToolWidget, Frame } from "./shared/app";
import { DataTable } from "./lib";

interface Product { id: number; sku: string; name: string; unit: string; on_hand: number; reorder_point: number; reorder_qty: number; unit_cost: number }
interface Data { products: Product[] }
interface Input { query?: string; low_stock_only?: boolean; limit?: number }

export function StockTable() {
  const { isConnected, error, outcome, cancelled, input } = useToolWidget<Input, Data>("stock-table");
  const data = outcome?.ok ? outcome.data : null;
  return (
    <Frame title="Stock table" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      {data && (
        <>
          <h1>Products & stock</h1>
          <p className="sub">{input?.low_stock_only ? "Low-stock only" : "All products"}{input?.query ? ` · matching "${input.query}"` : ""}</p>
          <DataTable
            caption="Inventory stock"
            columns={[
              { key: "sku", label: "SKU", format: "text" },
              { key: "name", label: "Product", format: "text" },
              { key: "on_hand", label: "On hand", format: "count" },
              { key: "unit", label: "Unit", format: "text" },
              { key: "reorder_point", label: "Reorder point", format: "count" },
            ]}
            rows={data.products.map((product) => ({ ...product }))}
          />
        </>
      )}
    </Frame>
  );
}
