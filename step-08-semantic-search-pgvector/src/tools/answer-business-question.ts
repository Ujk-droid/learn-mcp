import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { databaseToolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { formatRows, rowSchema, type Row } from "./format";

const DEFAULT_LIMIT = 10;

// strictObject: an unexpected argument (say, "sql") is rejected, not ignored.
const inputSchema = z.strictObject({
  question: z
    .enum(QUESTION_NAMES)
    .describe(
      "Which question to answer:\n" + QUESTION_NAMES.map((name) => `- ${name}: ${QUESTIONS[name].summary}`).join("\n"),
    ),
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Only count orders placed in this calendar year, e.g. 2026. Omit for all time."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe(
      `How many rows to return, 1 to 50 (default ${DEFAULT_LIMIT}). Used by ranked questions ` +
        "(top_products, best_customers, repeat_customers, revenue_by_city, slow_movers, largest_orders); ignored by the others.",
    ),
});

const outputSchema = z.object({
  question: z.enum(QUESTION_NAMES),
  year: z.number().int().nullable().describe("The year filter used, or null for all time."),
  rows: z.array(rowSchema).describe("The answer, one object per row. Money is in the company's currency, rounded to 2 decimals."),
});

export function registerAnswerBusinessQuestion(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company sales, from its sales database: " +
        "monthly revenue, top products, best customers, revenue by category or city, average order value, repeat customers, " +
        "slow-moving products, largest orders and sales by weekday. Optionally for one calendar year. " +
        "Use it whenever the user asks about sales figures, customers, products or trends. " +
        "Pick the closest question; if none fits, say which of the ten questions you can answer instead of guessing a number.",
      inputSchema: plainSchema(inputSchema),
      outputSchema: plainSchema(outputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, year, limit }) => {
      const { sql, usesLimit, summary } = QUESTIONS[question];
      // $1 (the company) is added by forTenant's query. $2 is the year; $3 the limit.
      const params: unknown[] = usesLimit ? [year ?? null, limit ?? DEFAULT_LIMIT] : [year ?? null];

      let rows: Row[];
      try {
        rows = await forTenant(tenant, (tx) => tx.query<Row>(sql, params), { readOnly: true });
      } catch (error) {
        return databaseToolError(error);
      }

      const period = year ? ` in ${year}` : "";
      const text =
        rows.length === 0
          ? `No sales data${period} for your company yet, so there's nothing to report for ${question}.`
          : `${summary.replace(/\.$/, "")}${period}:\n${formatRows(rows)}`;
      return { content: [{ type: "text", text }], structuredContent: { question, year: year ?? null, rows } };
    },
  );
}
