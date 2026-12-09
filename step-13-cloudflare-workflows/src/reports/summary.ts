/**
 * Step 13: the year-end report's arithmetic. Pure functions, no I/O, so the
 * Workflow's "compute summary" step gives the same answer every time it runs.
 *
 * Money is counted in whole CENTS (integers) until the very end, so adding
 * thousands of order lines never drifts the way adding floats can.
 */

/** One order line as a page step reads it from Neon. */
export interface ReportLine {
  orderId: string;
  month: number; // 1 to 12
  customer: string;
  product: string;
  quantity: number;
  cents: number; // quantity x unit price, in cents
}

/**
 * What ONE page step saves: a small aggregate of its orders, never the rows.
 * Workflows saves every step's result, so it must stay small (the limit is
 * 1 MiB per step); a few dozen names and twelve months easily fit.
 */
export interface PagePartial {
  orders: number;
  units: number;
  cents: number;
  months: number[]; // 12 entries, cents per month
  products: Record<string, { units: number; cents: number }>;
  customers: Record<string, { orders: number; cents: number }>;
  /** The last order id on this page: where the next page starts. */
  lastOrderId: string | null;
  /** True when the page was full, so there may be more orders. */
  full: boolean;
}

/** Most names one page result may carry; the smallest are folded into "Other". */
const MAX_NAMES_PER_PAGE = 200;
export const OTHER = "Other";

export function emptyPartial(): PagePartial {
  return { orders: 0, units: 0, cents: 0, months: Array(12).fill(0), products: {}, customers: {}, lastOrderId: null, full: false };
}

/** Aggregates one page's lines. `pageSize` says whether the page was full. */
export function aggregatePage(lines: ReportLine[], orderIds: string[], pageSize: number): PagePartial {
  const page = emptyPartial();
  const customerOrders = new Map<string, Set<string>>();
  for (const line of lines) {
    page.units += line.quantity;
    page.cents += line.cents;
    page.months[line.month - 1]! += line.cents;
    const product = (page.products[line.product] ??= { units: 0, cents: 0 });
    product.units += line.quantity;
    product.cents += line.cents;
    const customer = (page.customers[line.customer] ??= { orders: 0, cents: 0 });
    customer.cents += line.cents;
    if (!customerOrders.has(line.customer)) customerOrders.set(line.customer, new Set());
    customerOrders.get(line.customer)!.add(line.orderId);
  }
  for (const [name, ids] of customerOrders) page.customers[name]!.orders = ids.size;
  page.orders = orderIds.length;
  page.lastOrderId = orderIds.at(-1) ?? null;
  page.full = orderIds.length === pageSize;
  page.products = foldSmallest(page.products);
  page.customers = foldSmallest(page.customers);
  return page;
}

/** Keeps the result small: past MAX_NAMES_PER_PAGE names, the smallest are summed as "Other". */
function foldSmallest<T extends { cents: number }>(entries: Record<string, T>): Record<string, T> {
  const names = Object.keys(entries);
  if (names.length <= MAX_NAMES_PER_PAGE) return entries;
  const sorted = names.sort((a, b) => entries[b]!.cents - entries[a]!.cents);
  const kept: Record<string, T> = {};
  for (const name of sorted.slice(0, MAX_NAMES_PER_PAGE - 1)) kept[name] = entries[name]!;
  const other = { ...entries[sorted[MAX_NAMES_PER_PAGE - 1]!]! };
  for (const name of sorted.slice(MAX_NAMES_PER_PAGE)) {
    for (const [key, value] of Object.entries(entries[name]!)) {
      (other as Record<string, number>)[key] = ((other as Record<string, number>)[key] ?? 0) + (value as number);
    }
  }
  kept[OTHER] = other;
  return kept;
}

export interface SalesReport {
  year: number;
  orders: number;
  units: number;
  revenue: number;
  months: { month: number; revenue: number }[];
  best_month: { month: number; revenue: number } | null;
  top_products: { name: string; units: number; revenue: number }[];
  top_customers: { name: string; orders: number; revenue: number }[];
}

const TOP = 5;
const money = (cents: number) => Math.round(cents) / 100;

/** Merges every page into the finished report. */
export function buildReport(year: number, pages: PagePartial[]): SalesReport {
  const total = emptyPartial();
  for (const page of pages) {
    total.orders += page.orders;
    total.units += page.units;
    total.cents += page.cents;
    page.months.forEach((cents, i) => (total.months[i]! += cents));
    for (const [name, p] of Object.entries(page.products)) {
      const t = (total.products[name] ??= { units: 0, cents: 0 });
      t.units += p.units;
      t.cents += p.cents;
    }
    // A customer's orders on different pages are different orders (pages split by order), so counts add up.
    for (const [name, c] of Object.entries(page.customers)) {
      const t = (total.customers[name] ??= { orders: 0, cents: 0 });
      t.orders += c.orders;
      t.cents += c.cents;
    }
  }
  const months = total.months.map((cents, i) => ({ month: i + 1, revenue: money(cents) }));
  const best = total.months.reduce((bestIndex, cents, i) => (cents > total.months[bestIndex]! ? i : bestIndex), 0);
  const byCents = <T extends { cents: number }>(entries: Record<string, T>) =>
    Object.entries(entries)
      .filter(([name]) => name !== OTHER)
      .sort(([an, a], [bn, b]) => b.cents - a.cents || an.localeCompare(bn))
      .slice(0, TOP);
  return {
    year,
    orders: total.orders,
    units: total.units,
    revenue: money(total.cents),
    months,
    best_month: total.cents > 0 ? { month: best + 1, revenue: money(total.months[best]!) } : null,
    top_products: byCents(total.products).map(([name, p]) => ({ name, units: p.units, revenue: money(p.cents) })),
    top_customers: byCents(total.customers).map(([name, c]) => ({ name, orders: c.orders, revenue: money(c.cents) })),
  };
}
