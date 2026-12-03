/**
 * OrderForm: the screen for open_order_form.
 *
 * open_order_form gives us the company's customers and products to pick
 * from (and anything the model already knew, as a pre-fill). On submit the
 * form calls create_order THROUGH THE HOST (book lesson 20.3). That is the
 * same tool the model can call, with the same checks: the server takes the
 * company from the user's token, prices every line from the catalog, and
 * saves the order and its lines together or not at all. Clicking "Create
 * order" is the user's own confirmation.
 */
import { type FormEvent, useEffect, useState } from "react";
import { callTool, Frame, money, useToolWidget } from "./shared/app";

interface Customer {
  name: string;
  email: string;
  city: string;
}
interface Product {
  name: string;
  price: number;
}
interface Item {
  product: string;
  quantity: number;
}
interface Options {
  customers: Customer[];
  products: Product[];
  truncated: boolean;
  prefill: { customer_email: string | null; items: Item[] };
}
interface Created {
  order_ref: string;
  order_date: string;
  customer: string;
  city: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
}

const MAX_LINES = 25;
const today = () => new Date().toISOString().slice(0, 10);

export function OrderForm() {
  const { app, isConnected, error, outcome, cancelled } = useToolWidget<unknown, Options>("order-form");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Item[]>([{ product: "", quantity: 1 }]);
  const [orderRef, setOrderRef] = useState("");
  const [date, setDate] = useState(today());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  const options = outcome?.ok ? outcome.data : null;
  // Fill in what the model already knew (only values that exist in the lists).
  useEffect(() => {
    if (!options) return;
    const known = new Set(options.products.map((p) => p.name));
    const email = options.prefill.customer_email;
    if (email && options.customers.some((c) => c.email === email)) setCustomer(email);
    const items = options.prefill.items.filter((i) => known.has(i.product));
    if (items.length > 0) setLines(items);
  }, [options]);

  if (!options) return <Frame title="New order" isConnected={isConnected} error={error} cancelled={cancelled} outcome={outcome} />;

  const price = new Map(options.products.map((p) => [p.name, p.price]));
  const estimate = lines.reduce((sum, l) => sum + (price.get(l.product) ?? 0) * l.quantity, 0);
  const chosen = lines.filter((l) => l.product !== "");
  const duplicate = new Set(chosen.map((l) => l.product)).size !== chosen.length;
  const ready = customer !== "" && chosen.length > 0 && !duplicate && chosen.every((l) => l.quantity >= 1) && !busy && !created;

  const update = (i: number, change: Partial<Item>) => setLines((all) => all.map((l, j) => (j === i ? { ...l, ...change } : l)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!app || !ready) return;
    setBusy(true);
    setProblem(null);
    // No company, no prices: the server decides both.
    const result = await callTool<Created>(app, "create_order", {
      customer_email: customer,
      items: chosen,
      order_date: date,
      ...(orderRef.trim() && { order_ref: orderRef.trim().toUpperCase() }),
    });
    setBusy(false);
    if (!result.ok) return setProblem(result.message);
    setCreated(result.data);
    // Tell the model quietly, so it knows the order exists if the user asks about it next.
    await app
      .updateModelContext({
        content: [{ type: "text", text: `The user created order ${result.data.order_ref} for ${result.data.customer} in the order form (total ${result.data.total}).` }],
      })
      .catch(() => {});
  }

  if (created) {
    return (
      <main className="widget" aria-label="New order">
        <h1>Order {created.order_ref} created</h1>
        <p className="status ok" role="status">
          {created.order_date} · {created.customer} ({created.city}) · total {money(created.total)}
        </p>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">Qty</th>
                <th scope="col" className="num">Price</th>
                <th scope="col" className="num">Line total</th>
              </tr>
            </thead>
            <tbody>
              {created.lines.map((l) => (
                <tr key={l.product}>
                  <td>{l.product}</td>
                  <td className="num">{l.quantity}</td>
                  <td className="num">{money(l.unit_price)}</td>
                  <td className="num">{money(l.line_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </main>
    );
  }

  return (
    <main className="widget" aria-label="New order">
      <h1>New order</h1>
      <p className="sub">Prices come from your catalog when the order is saved.{options.truncated && " Only the first 200 customers and products are listed."}</p>
      <form onSubmit={submit}>
        <label>
          Customer
          <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
            <option value="">Choose a customer…</option>
            {options.customers.map((c) => (
              <option key={c.email} value={c.email}>
                {c.name} ({c.city})
              </option>
            ))}
          </select>
        </label>
        {lines.map((line, i) => (
          <div className="line" key={i}>
            <label>
              Product {i + 1}
              <select value={line.product} onChange={(e) => update(i, { product: e.target.value })}>
                <option value="">Choose a product…</option>
                {options.products.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} ({money(p.price)})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Quantity
              <input type="number" min={1} max={10000} value={line.quantity} onChange={(e) => update(i, { quantity: Math.max(1, Math.trunc(Number(e.target.value) || 1)) })} />
            </label>
            <button type="button" aria-label={`Remove product ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((all) => all.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
        ))}
        <div className="row">
          <button type="button" disabled={lines.length >= MAX_LINES} onClick={() => setLines((all) => [...all, { product: "", quantity: 1 }])}>
            Add a product
          </button>
          <span className="total">Estimated total: {money(estimate)}</span>
        </div>
        {duplicate && <p className="status error">Each product can appear once: add up the quantities instead.</p>}
        <div className="fields">
          <label>
            Order date
            <input type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} required />
          </label>
          <label>
            Your reference (optional)
            <input value={orderRef} placeholder="e.g. PO-2291" maxLength={40} pattern="[A-Za-z0-9][A-Za-z0-9-]{2,39}" onChange={(e) => setOrderRef(e.target.value)} />
          </label>
        </div>
        <div className="row">
          <button className="primary" type="submit" disabled={!ready}>
            {busy ? "Creating…" : "Create order"}
          </button>
          {problem && (
            <span className="status error" role="alert">
              {problem}
            </span>
          )}
        </div>
      </form>
    </main>
  );
}

