/**
 * OrdersTable: the screen for list_orders.
 *
 * The host hands us the tool's arguments (the filters the model chose) and
 * its result (one page of orders). "Load more" calls list_orders again
 * through the host with the nextCursor and the SAME filters, and appends.
 */
import { useEffect, useState } from "react";
import { callTool, Frame, money, useToolWidget } from "./shared/app";

interface Filters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  limit?: number;
}
interface Order {
  order_ref: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface Page {
  orders: Order[];
  nextCursor: string | null;
}

export function OrdersTable() {
  const { app, isConnected, error, input, outcome, cancelled } = useToolWidget<Filters & { cursor?: string }, Page>("orders-table");
  const [orders, setOrders] = useState<Order[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // A new result from the model replaces whatever the table showed.
  useEffect(() => {
    if (outcome?.ok) {
      setOrders(outcome.data.orders);
      setNext(outcome.data.nextCursor);
      setProblem(null);
    }
  }, [outcome]);

  async function loadMore() {
    if (!app || !next) return;
    setLoading(true);
    setProblem(null);
    // Same filters as the model's call; only the cursor changes. No company
    // is passed: the server takes it from the signed-in user's token.
    const { cursor: _first, ...filters } = input ?? {};
    const page = await callTool<Page>(app, "list_orders", { ...filters, cursor: next });
    setLoading(false);
    if (!page.ok) return setProblem(page.message);
    setOrders((shown) => [...shown, ...page.data.orders]);
    setNext(page.data.nextCursor);
  }

  const filters = describe(input);
  const total = orders.reduce((sum, o) => sum + o.total, 0);
  return (
    <Frame title="Orders" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome}>
      <h1>Orders</h1>
      <p className="sub">{filters ? `${filters}. ` : ""}Newest first.</p>
      {orders.length === 0 ? (
        <p className="status">No orders match these filters.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">Products</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.order_ref}>
                  <td>{o.order_ref}</td>
                  <td>{o.order_date}</td>
                  <td>{o.customer}</td>
                  <td>{o.city}</td>
                  <td className="num">{o.lines}</td>
                  <td className="num">{o.units}</td>
                  <td className="num">{money(o.total)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={6}>{orders.length} order(s) shown</td>
                <td className="num">{money(total)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <div className="row">
        {next && (
          <button type="button" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
        {problem && (
          <span className="status error" role="alert">
            {problem}
          </span>
        )}
      </div>
    </Frame>
  );
}

/** The filters in words, e.g. "Customer contains 'harbor', from 2026-01-01". */
function describe(f: Filters | undefined): string {
  if (!f) return "";
  const parts: string[] = [];
  if (f.customer) parts.push(`customer contains “${f.customer}”`);
  if (f.product) parts.push(`product contains “${f.product}”`);
  if (f.from) parts.push(`from ${f.from}`);
  if (f.to) parts.push(`to ${f.to}`);
  const text = parts.join(", ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : "";
}

