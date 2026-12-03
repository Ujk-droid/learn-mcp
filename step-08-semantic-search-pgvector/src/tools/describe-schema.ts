import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { databaseToolError } from "./errors";
import { plainSchema } from "./plain-schema";

// The five normalized tables (migration 0004), in parent-to-child order, with
// what each one is for. The staging tables are a raw import, not the design.
const TABLES = [
  { name: "categories", purpose: "Product categories, one row per category name." },
  { name: "customers", purpose: "The company's customers (shops), one row per customer; name and city are stored only here." },
  { name: "products", purpose: "The product catalog, one row per product, each in one category, with today's list price." },
  { name: "orders", purpose: "One row per order: which customer, and when." },
  { name: "order_items", purpose: "One row per product on an order: quantity and the price it was actually sold at." },
] as const;
const TABLE_NAMES = TABLES.map((t) => t.name);

const columnSchema = z.object({
  name: z.string(),
  type: z.string().describe("Postgres type, e.g. bigint, text, numeric(10,2), date."),
  nullable: z.boolean(),
  comment: z.string().optional().describe("Why the column exists, where the design needs explaining."),
});

const tableSchema = z.object({
  name: z.string(),
  purpose: z.string(),
  rowsInYourCompany: z.number().int().describe("How many rows the signed-in user's company has in this table."),
  columns: z.array(columnSchema),
  primaryKey: z.string().describe("e.g. PRIMARY KEY (org_id, order_id)"),
  foreignKeys: z.array(z.string()).describe("Each points at another table; all include org_id, so rows never point across companies."),
  unique: z.array(z.string()),
  checks: z.array(z.string()),
});

const outputSchema = z.object({ tables: z.array(tableSchema) });

interface ColumnRow { table_name: string; column_name: string; data_type: string; nullable: boolean; comment: string | null }
interface ConstraintRow { table_name: string; kind: "p" | "f" | "u" | "c"; definition: string }
type CountRow = Record<(typeof TABLE_NAMES)[number], number>;

export function registerDescribeSchema(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the sales database's design: the five tables (categories, customers, products, orders, order_items), " +
        "their columns and types, primary keys, foreign keys, UNIQUE and CHECK rules, and how many rows the user's company has in each. " +
        "Use it when the user asks how the data is organized, what a table or column means, how tables relate, or why the design is normalized. " +
        "It returns no sales figures; for those, use answer_business_question.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(outputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let columns: ColumnRow[], constraints: ConstraintRow[], counts: CountRow | undefined;
      try {
        // One read-only transaction for the whole answer.
        ({ columns, constraints, counts } = await forTenant(
          tenant,
          async (tx) => ({
            // The schema's shape is the same for every company and holds no
            // rows, so it's read from Postgres's catalog with no company bound.
            columns: await tx.catalog<ColumnRow>(
              `SELECT cl.relname AS table_name, a.attname AS column_name,
                      format_type(a.atttypid, a.atttypmod) AS data_type,
                      NOT a.attnotnull AS nullable,
                      col_description(cl.oid, a.attnum) AS comment
                 FROM pg_attribute a
                 JOIN pg_class cl     ON cl.oid = a.attrelid
                 JOIN pg_namespace n  ON n.oid = cl.relnamespace
                WHERE n.nspname = 'public' AND cl.relname = ANY($1::text[])
                  AND a.attnum > 0 AND NOT a.attisdropped
                ORDER BY cl.relname, a.attnum`,
              [TABLE_NAMES],
            ),
            constraints: await tx.catalog<ConstraintRow>(
              `SELECT cl.relname AS table_name, con.contype AS kind, pg_get_constraintdef(con.oid) AS definition
                 FROM pg_constraint con
                 JOIN pg_class cl    ON cl.oid = con.conrelid
                 JOIN pg_namespace n ON n.oid = cl.relnamespace
                WHERE n.nspname = 'public' AND cl.relname = ANY($1::text[])
                ORDER BY cl.relname, con.conname`,
              [TABLE_NAMES],
            ),
            // The row counts ARE company data, so they go through query ($1 = company).
            counts: (
              await tx.query<CountRow>(
                `SELECT (SELECT count(*)::int FROM categories  WHERE org_id = $1) AS categories,
                        (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customers,
                        (SELECT count(*)::int FROM products    WHERE org_id = $1) AS products,
                        (SELECT count(*)::int FROM orders      WHERE org_id = $1) AS orders,
                        (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items`,
              )
            )[0],
          }),
          { readOnly: true },
        ));
      } catch (error) {
        return databaseToolError(error);
      }

      const tables = TABLES.map((t) => {
        const own = constraints.filter((c) => c.table_name === t.name);
        const byKind = (kind: ConstraintRow["kind"]) => own.filter((c) => c.kind === kind).map((c) => c.definition);
        return {
          name: t.name,
          purpose: t.purpose,
          rowsInYourCompany: counts?.[t.name] ?? 0,
          columns: columns
            .filter((c) => c.table_name === t.name)
            .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.nullable, ...(c.comment ? { comment: c.comment } : {}) })),
          primaryKey: byKind("p")[0] ?? "",
          foreignKeys: byKind("f"),
          unique: byKind("u"),
          checks: byKind("c"),
        };
      });

      const text =
        "The sales database (3NF; every key starts with org_id, the company):\n" +
        tables
          .map(
            (t) =>
              `- ${t.name} (${t.rowsInYourCompany} rows for your company): ${t.purpose}\n` +
              `  columns: ${t.columns.map((c) => c.name).join(", ")}\n` +
              `  ${t.primaryKey}` +
              (t.foreignKeys.length ? `\n  ${t.foreignKeys.join("\n  ")}` : ""),
          )
          .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { tables } };
    },
  );
}
