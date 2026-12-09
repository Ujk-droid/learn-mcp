import { describe, expect, it } from "vitest";
import { batchRows, checkOrderRows, MAX_CSV_BYTES, MAX_ROWS, parseCsv, readOrderCsv, ROWS_PER_MESSAGE, type ImportRow } from "../src/imports/csv";
import { retryDelaySeconds } from "../src/imports/consumer";

/** Step 12: reading and batching the CSV. No database, no queue. */

const HEADER = "order_ref,order_date,customer_email,product,quantity";

describe("parseCsv", () => {
  it("reads quotes, commas and line breaks inside quotes, and CRLF", () => {
    const parsed = parseCsv('a,b\r\n"x, y","say ""hi""\nthere"\r\n');
    expect(parsed).toEqual({ ok: true, records: [["a", "b"], ["x, y", 'say "hi"\nthere']] });
  });

  it("refuses an unclosed quote", () => {
    expect(parseCsv('a\n"oops').ok).toBe(false);
  });
});

describe("readOrderCsv", () => {
  it("accepts the columns in any order and case, numbering rows from line 2", () => {
    const read = readOrderCsv("Quantity,PRODUCT,order_ref,customer_email,order_date\n3,Flour,PO-1,a@b.example,2026-03-01\n");
    expect(read).toEqual({
      ok: true,
      rows: [{ row: 2, order_ref: "PO-1", order_date: "2026-03-01", customer_email: "a@b.example", product: "Flour", quantity: "3" }],
    });
  });

  it("names missing, unknown and repeated columns", () => {
    const read = readOrderCsv("order_ref,order_ref,price,product,quantity\nx,x,1,y,1");
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.message).toContain("missing order_date, customer_email");
    expect(read.message).toContain('unknown "price"');
    expect(read.message).toContain("repeated order_ref");
  });

  it("refuses a file that is too big, too long, empty or ragged, saying what to do", () => {
    const big = readOrderCsv(HEADER + "\n" + "x".repeat(MAX_CSV_BYTES));
    expect(big.ok || big.message).toContain("Split the file");
    const long = readOrderCsv([HEADER, ...Array.from({ length: MAX_ROWS + 1 }, () => "P,2026-01-01,a@b.c,x,1")].join("\n"));
    expect(long.ok || long.message).toContain(`limit is ${MAX_ROWS}`);
    expect(readOrderCsv(HEADER).ok).toBe(false);
    const ragged = readOrderCsv(`${HEADER}\nPO-1,2026-03-01,a@b.example,Flour`);
    expect(ragged.ok || ragged.message).toContain("Line 2 has 4 fields");
  });
});

const row = (n: number, ref: string, product = "Flour"): ImportRow => ({
  row: n,
  order_ref: ref,
  order_date: "2026-03-01",
  customer_email: "a@b.example",
  product,
  quantity: "1",
});

describe("batchRows", () => {
  it("keeps every order's lines in one message and messages at most ROWS_PER_MESSAGE rows", () => {
    // 30 two-line orders = 60 rows: 25 orders (50 rows) fit in the first message.
    const rows = Array.from({ length: 30 }, (_, i) => [row(2 + 2 * i, `PO-${i}`, "A"), row(3 + 2 * i, `PO-${i}`, "B")]).flat();
    const { batches, orders } = batchRows(rows);
    expect(orders).toBe(30);
    expect(batches.map((b) => b.length)).toEqual([50, 10]);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(ROWS_PER_MESSAGE);
      const refs = new Set(batch.map((r) => r.order_ref));
      for (const other of batches.filter((b) => b !== batch)) expect(other.some((r) => refs.has(r.order_ref))).toBe(false);
    }
  });
});

describe("checkOrderRows", () => {
  const today = "2026-12-09";
  it("accepts a good order and lower-cases the email", () => {
    const check = checkOrderRows([{ ...row(2, "PO-1"), customer_email: "A@B.example" }], today);
    expect(check).toEqual({ ok: true, order_ref: "PO-1", order_date: "2026-03-01", customer_email: "a@b.example", items: [{ product: "Flour", quantity: 1 }] });
  });

  it.each([
    [[row(2, "po 1")], "order_ref must be"],
    [[{ ...row(2, "PO-1"), order_date: "2026-02-30" }], "isn't a real date"],
    [[{ ...row(2, "PO-1"), order_date: "2027-01-01" }], "in the future"],
    [[{ ...row(2, "PO-1"), customer_email: "nope" }], "isn't an email"],
    [[{ ...row(2, "PO-1"), quantity: "1.5" }], "whole number"],
    [[row(2, "PO-1"), row(3, "PO-1")], "appears twice"],
    [[row(2, "PO-1"), { ...row(3, "PO-1", "Oats"), order_date: "2026-03-02" }], "different order_date"],
  ])("refuses %#", (lines, reason) => {
    const check = checkOrderRows(lines, today);
    expect(check.ok || check.reason).toContain(reason);
  });
});

describe("retryDelaySeconds", () => {
  it("doubles from 10 seconds and stops at 60", () => {
    expect([1, 2, 3, 4, 5].map(retryDelaySeconds)).toEqual([10, 20, 40, 60, 60]);
  });
});
