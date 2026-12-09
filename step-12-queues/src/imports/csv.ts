import { z } from "zod";
import { customerEmailSchema, orderRefSchema } from "../tools/create-order";
import { isoDate } from "../tools/dates";

/**
 * Step 12: reading a CSV of orders and cutting it into queue messages.
 *
 * Pure functions, no I/O: the tool runs them before anything is recorded,
 * so a bad file is refused at once with an error that says how to fix it.
 * Rows are NOT checked against the database here (customers, products):
 * that happens in the consumer, which reports each bad row with a reason.
 */

/** The columns, one row per order line. Rows sharing an order_ref make one order. */
export const CSV_COLUMNS = ["order_ref", "order_date", "customer_email", "product", "quantity"] as const;
/** The CSV travels inside the tool call, through the model's context, so it stays small. */
export const MAX_CSV_BYTES = 100_000;
export const MAX_ROWS = 1_000;
/** Same as create_order: at most 25 different products in one order. */
export const MAX_LINES_PER_ORDER = 25;
/** Rows per queue message: small enough for one short transaction, big enough to save round trips. */
export const ROWS_PER_MESSAGE = 50;

/** One CSV data row, as text, with its line number (the header is line 1). */
export const importRowSchema = z.strictObject({
  row: z.number().int().min(2).max(MAX_ROWS + 1),
  order_ref: z.string().max(200),
  order_date: z.string().max(200),
  customer_email: z.string().max(400),
  product: z.string().max(400),
  quantity: z.string().max(200),
});
export type ImportRow = z.infer<typeof importRowSchema>;

/** One order's checked values, or the reason its rows fail. */
export type CheckedLine = { product: string; quantity: number };

export type ParseResult = { ok: true; rows: ImportRow[] } | { ok: false; message: string };

/**
 * RFC 4180 CSV: commas, double quotes around a field that holds a comma,
 * quote or line break, "" for a quote inside quotes, CRLF or LF line ends.
 * Small on purpose, so it can be read in one sitting; no dependency needed.
 */
export function parseCsv(text: string): { ok: true; records: string[][] } | { ok: false; message: string } {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') {
      if (field.length > 0) return { ok: false, message: `Line ${records.length + 1}: a quote can only start a field. Put the whole field in quotes.` };
      quoted = true; i++; continue;
    }
    if (ch === ",") { record.push(field); field = ""; i++; continue; }
    if (ch === "\r" || ch === "\n") {
      record.push(field); field = "";
      records.push(record); record = [];
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += ch; i++;
  }
  if (quoted) return { ok: false, message: "The CSV ends inside a quoted field. Check that every opening quote has a closing quote." };
  if (field.length > 0 || record.length > 0) { record.push(field); records.push(record); }
  // Blank lines (a trailing newline, an empty line between rows) carry no data.
  return { ok: true, records: records.filter((r) => !(r.length === 1 && r[0]!.trim() === "")) };
}

/**
 * Checks the size, the header and every row's column count, then returns
 * the rows with their CSV line numbers. Every refusal says what to change.
 */
export function readOrderCsv(csv: string): ParseResult {
  const bytes = new TextEncoder().encode(csv).length;
  if (bytes > MAX_CSV_BYTES) {
    return {
      ok: false,
      message:
        `The CSV is ${Math.ceil(bytes / 1000)} KB; the limit is ${MAX_CSV_BYTES / 1000} KB per import, because it travels inside the conversation. ` +
        "Split the file and import the parts one after another.",
    };
  }
  const parsed = parseCsv(csv.replace(/^﻿/, "")); // a spreadsheet's byte-order mark isn't data
  if (!parsed.ok) return parsed;
  const [header, ...data] = parsed.records;
  if (!header) return { ok: false, message: `The CSV is empty. Its first line must be the header: ${CSV_COLUMNS.join(",")}` };

  // Header: exactly these columns, any order, any case.
  const names = header.map((h) => h.trim().toLowerCase());
  const missing = CSV_COLUMNS.filter((c) => !names.includes(c));
  const unknown = names.filter((n) => !(CSV_COLUMNS as readonly string[]).includes(n));
  const repeated = names.filter((n, idx) => names.indexOf(n) !== idx);
  if (missing.length || unknown.length || repeated.length) {
    const parts = [
      missing.length ? `missing ${missing.join(", ")}` : "",
      unknown.length ? `unknown ${unknown.map((u) => `"${u.slice(0, 40)}"`).join(", ")}` : "",
      repeated.length ? `repeated ${[...new Set(repeated)].join(", ")}` : "",
    ].filter(Boolean);
    return { ok: false, message: `The CSV header is wrong (${parts.join("; ")}). The first line must name exactly these columns: ${CSV_COLUMNS.join(",")}` };
  }
  if (data.length === 0) return { ok: false, message: "The CSV has a header but no rows. Add one row per order line." };
  if (data.length > MAX_ROWS) {
    return { ok: false, message: `The CSV has ${data.length} rows; the limit is ${MAX_ROWS} per import. Split the file and import the parts one after another.` };
  }

  const index = Object.fromEntries(CSV_COLUMNS.map((c) => [c, names.indexOf(c)])) as Record<(typeof CSV_COLUMNS)[number], number>;
  const rows: ImportRow[] = [];
  for (const [n, record] of data.entries()) {
    const line = n + 2; // the header is line 1
    if (record.length !== header.length) {
      return { ok: false, message: `Line ${line} has ${record.length} fields but the header has ${header.length}. Fix that line (a comma inside a value needs quotes) and try again.` };
    }
    const value = (c: (typeof CSV_COLUMNS)[number]) => record[index[c]]!.trim().slice(0, 200);
    rows.push({
      row: line,
      order_ref: value("order_ref"),
      order_date: value("order_date"),
      customer_email: value("customer_email"),
      product: value("product"),
      quantity: value("quantity"),
    });
  }
  return { ok: true, rows };
}

/**
 * Groups rows into orders (by order_ref, in first-seen order), then packs
 * WHOLE orders into messages of at most ROWS_PER_MESSAGE rows, so an order's
 * lines are always written together in one transaction.
 */
export function batchRows(rows: ImportRow[]): { batches: ImportRow[][]; orders: number } {
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) {
    // A row with no order_ref is its own "order", so it fails on its own.
    const key = row.order_ref === "" ? `\u0000row-${row.row}` : row.order_ref;
    orders.set(key, [...(orders.get(key) ?? []), row]);
  }
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const lines of orders.values()) {
    if (current.length > 0 && current.length + lines.length > ROWS_PER_MESSAGE) {
      batches.push(current);
      current = [];
    }
    current.push(...lines);
  }
  if (current.length > 0) batches.push(current);
  return { batches, orders: orders.size };
}

export type OrderCheck =
  | { ok: true; order_ref: string; order_date: string; customer_email: string; items: CheckedLine[] }
  | { ok: false; reason: string };

/**
 * Checks one order's rows on their own (no database): the same rules as
 * create_order's input schema. The consumer then checks the customer and
 * products in the company's data.
 */
export function checkOrderRows(lines: ImportRow[], today: string): OrderCheck {
  const first = lines[0]!;
  const fail = (reason: string): OrderCheck => ({ ok: false, reason });
  if (!orderRefSchema.safeParse(first.order_ref).success) {
    return fail("order_ref must be 3 to 40 capital letters, digits and dashes, e.g. PO-2291.");
  }
  if (lines.length > MAX_LINES_PER_ORDER) return fail(`An order can have at most ${MAX_LINES_PER_ORDER} lines; this one has ${lines.length}.`);
  const dates = new Set(lines.map((l) => l.order_date));
  const emails = new Set(lines.map((l) => l.customer_email.toLowerCase()));
  if (dates.size > 1) return fail("The rows of one order have different order_date values. Use one date per order_ref.");
  if (emails.size > 1) return fail("The rows of one order have different customer_email values. Use one customer per order_ref.");
  if (!isoDate.safeParse(first.order_date).success) return fail(`order_date "${first.order_date.slice(0, 20)}" isn't a real date in YYYY-MM-DD form.`);
  if (first.order_date > today) return fail(`order_date ${first.order_date} is in the future.`);
  if (!customerEmailSchema.safeParse(first.customer_email).success) return fail(`customer_email "${first.customer_email.slice(0, 60)}" isn't an email address.`);

  const items: CheckedLine[] = [];
  for (const line of lines) {
    if (line.product === "" || line.product.length > 120) return fail(`Line ${line.row}: product must be 1 to 120 characters.`);
    if (!/^\d{1,5}$/.test(line.quantity) || Number(line.quantity) < 1 || Number(line.quantity) > 10_000) {
      return fail(`Line ${line.row}: quantity "${line.quantity.slice(0, 20)}" must be a whole number from 1 to 10,000.`);
    }
    if (items.some((i) => i.product === line.product)) return fail(`Product "${line.product}" appears twice in this order. Put it on one line and add up the quantities.`);
    items.push({ product: line.product, quantity: Number(line.quantity) });
  }
  return { ok: true, order_ref: first.order_ref, order_date: first.order_date, customer_email: first.customer_email.toLowerCase(), items };
}
