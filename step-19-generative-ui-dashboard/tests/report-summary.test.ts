import { describe, expect, it } from "vitest";
import { aggregatePage, buildReport, OTHER, type ReportLine } from "../src/reports/summary";

/** Step 13: the report's arithmetic. No database, no Workflow. */

const line = (orderId: string, month: string, customer: string, product: string, quantity: number, cents: number): ReportLine => ({
  orderId,
  month,
  customer,
  product,
  quantity,
  cents,
});

describe("aggregatePage", () => {
  it("sums cents by month, product and customer, and counts each customer's orders once", () => {
    const page = aggregatePage(
      [line("1", "2026-01", "Acme", "Tea", 2, 840), line("1", "2026-01", "Acme", "Coffee", 1, 1850), line("2", "2026-03", "Acme", "Tea", 1, 420), line("3", "2026-03", "Birch", "Tea", 5, 2100)],
      ["1", "2", "3"],
      3,
    );
    expect(page).toMatchObject({ orders: 3, units: 9, cents: 5210, lastOrderId: "3", full: true });
    expect(page.months["2026-01"]).toBe(2690);
    expect(page.months["2026-03"]).toBe(2520);
    expect(page.products.Tea).toEqual({ units: 8, cents: 3360 });
    expect(page.customers.Acme).toEqual({ orders: 2, cents: 3110 });
  });

  it("folds names past 200 into Other, so a step result stays small", () => {
    const lines = Array.from({ length: 250 }, (_, i) => line(String(i), "2026-01", `C${i}`, `P${i}`, 1, i + 1));
    const page = aggregatePage(lines, lines.map((l) => l.orderId), 500);
    expect(Object.keys(page.products)).toHaveLength(200);
    expect(page.products[OTHER]).toBeDefined();
    expect(page.full).toBe(false);
  });
});

describe("buildReport", () => {
  it("merges pages into totals, twelve months, the best month and the top five", () => {
    const a = aggregatePage([line("1", "2026-02", "Acme", "Tea", 1, 1000)], ["1"], 1);
    const b = aggregatePage([line("2", "2026-07", "Birch", "Coffee", 3, 4500), line("3", "2026-07", "Acme", "Tea", 1, 1001)], ["2", "3"], 2);
    const report = buildReport(2026, [a, b]);
    expect(report).toMatchObject({ year: 2026, orders: 3, units: 5, revenue: 65.01, best_month: { month: "2026-07", revenue: 55.01 } });
    expect(report.months).toHaveLength(12);
    expect(report.top_products).toEqual([
      { name: "Coffee", units: 3, revenue: 45 },
      { name: "Tea", units: 2, revenue: 20.01 },
    ]);
    expect(report.top_customers[0]).toEqual({ name: "Birch", orders: 1, revenue: 45 });
    expect(report.top_customers[1]).toEqual({ name: "Acme", orders: 2, revenue: 20.01 });
  });

  it("covers several years: every month of each year, and the best month across them", () => {
    const a = aggregatePage([line("1", "2025-11", "Acme", "Tea", 1, 1000), line("2", "2026-02", "Acme", "Tea", 2, 3000)], ["1", "2"], 2);
    const report = buildReport(2025, [a], 2026);
    expect(report).toMatchObject({ year: 2025, to_year: 2026, orders: 2, revenue: 40, best_month: { month: "2026-02", revenue: 30 } });
    expect(report.months).toHaveLength(24);
    expect(report.months[0]).toEqual({ month: "2025-01", revenue: 0 });
    expect(report.months[23]).toEqual({ month: "2026-12", revenue: 0 });
  });

  it("has no best month for a year with no sales", () => {
    expect(buildReport(2020, [])).toMatchObject({ orders: 0, revenue: 0, best_month: null, top_products: [] });
  });
});
