import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { EVENT_NAMES, nextStepFor } from "../events/catalog";
import { recentEvents } from "../events/outbox";
import type { TenantContext } from "../tenant/context";
import { databaseToolError } from "./errors";
import { plainSchema } from "./plain-schema";

/**
 * Step 15: list_recent_events, the FALLBACK for clients that don't support
 * the Events extension yet (at the time of writing, Claude and ChatGPT
 * don't support poll delivery). The model calls it when the user asks
 * "what happened?", and gets the same events, from the same outbox, as an
 * events/poll would. Each event carries a next step, which is how an event
 * leads the model to an action: a threshold event suggests starting the
 * report task (generate_sales_report), an order suggests the orders table.
 */

const input = z.strictObject({
  name: z.enum(EVENT_NAMES).optional().describe("Only this event type. Leave out for both."),
  since_hours: z.number().int().min(1).max(168).default(24).describe("How far back to look, in hours (1 to 168). Default 24."),
  limit: z.number().int().min(1).max(50).default(20).describe("At most this many events, newest first (1 to 50). Default 20."),
});

const output = z.object({
  events: z.array(
    z.object({
      event_id: z.string(),
      name: z.enum(EVENT_NAMES),
      occurred_at: z.string(),
      data: z.record(z.string(), z.unknown()),
      next_step: z.string(),
    }),
  ),
  since_hours: z.number(),
});

export function registerEventTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_recent_events",
    {
      title: "List recent events",
      description:
        "Lists what happened recently in the signed-in user's company, newest first: order.created (an order was saved, with its reference, " +
        "date, customer name and total) and sales.threshold_reached (a month's sales reached the company's monthly threshold). " +
        "Use it when the user asks what's new, or to check for events in a client that can't subscribe to them. " +
        "Each event has a next_step: offer it to the user, e.g. build the sales report after a threshold event.",
      inputSchema: plainSchema(input),
      outputSchema: plainSchema(output),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, since_hours, limit }) => {
      let rows;
      try {
        rows = await forTenant(tenant, (tx) => recentEvents(tx.query, { name: name ?? null, hours: since_hours, limit }), { readOnly: true });
      } catch (error) {
        return databaseToolError(error);
      }
      const events = rows.map((e) => ({
        event_id: e.event_id,
        name: e.name,
        occurred_at: e.occurred_at,
        data: e.payload,
        next_step: nextStepFor(e.name, e.payload),
      }));
      const text =
        events.length === 0
          ? `No ${name ?? "events"} in the last ${since_hours} hours.`
          : events
              .map((e) =>
                e.name === "order.created"
                  ? `${e.occurred_at} order.created: ${String(e.data.order_ref)} for ${String(e.data.customer)}, total ${String(e.data.total)}.`
                  : `${e.occurred_at} sales.threshold_reached: ${String(e.data.month)} sales reached ${String(e.data.total)} (threshold ${String(e.data.threshold)}). ${e.next_step}`,
              )
              .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { events, since_hours } };
    },
  );
}
