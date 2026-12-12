import { z } from "zod";

/**
 * Step 15: the two events this server offers, through the MCP Events
 * extension (io.modelcontextprotocol/events, Beta; spec:
 * https://github.com/modelcontextprotocol/ext-events, specification/beta/events).
 *
 * Each event has:
 *   - a NAME the client subscribes to;
 *   - an INPUT schema: the subscription's arguments (filters);
 *   - a PAYLOAD schema: the `data` of every occurrence.
 *
 * Payloads are small and actionable: enough for the model to decide what to
 * do next (look at the order, start a report), never a customer's email,
 * address or anything else it doesn't need. One Zod schema per shape gives
 * the TypeScript type, the runtime check and the JSON Schema in events/list.
 *
 * Schemas only ever GROW (new optional fields): a subscription can outlive
 * the events/list answer it was made from (the spec's schema evolution rule).
 */

/** order.created: an order was saved (create_order, submit_draft or an import). */
export const orderCreatedPayload = z.object({
  order_ref: z.string().describe("The order's reference, e.g. ORD-20260310-001."),
  order_date: z.string().describe("The order date, YYYY-MM-DD."),
  customer: z.string().describe("The customer's name (never their email or address)."),
  total: z.number().describe("The order total in the company's currency."),
  lines: z.number().int().describe("How many different products the order has."),
});
export type OrderCreated = z.infer<typeof orderCreatedPayload>;

export const orderCreatedArguments = z
  .object({
    min_total: z
      .number()
      .min(0)
      .max(1_000_000_000)
      .optional()
      .describe("Only orders with at least this total. Leave out for every order."),
  })
  .strict();

/** sales.threshold_reached: a calendar month's sales first reached the company's monthly threshold. */
export const thresholdReachedPayload = z.object({
  month: z.string().describe("The month, YYYY-MM."),
  total: z.number().describe("The month's sales total when the threshold was reached."),
  threshold: z.number().describe("The company's monthly sales threshold (get_company_settings)."),
  order_ref: z.string().describe("The order that took the month over the threshold."),
});
export type ThresholdReached = z.infer<typeof thresholdReachedPayload>;

export const thresholdReachedArguments = z.object({}).strict();

/** Every argument any event accepts (each event's own schema decides which it allows). */
export type SubscriptionArguments = { min_total?: number };

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export const isEventName = (name: string): name is EventName => (EVENT_NAMES as readonly string[]).includes(name);

/** The subscription arguments a name accepts (validated; unknown keys refused). */
export const argumentsFor: Record<EventName, z.ZodType<SubscriptionArguments>> = {
  "order.created": orderCreatedArguments,
  "sales.threshold_reached": thresholdReachedArguments,
};

/** Delivery modes offered. Push (events/stream) needs a long-lived request per subscription, which a stateless Worker doesn't hold. */
export const DELIVERY = ["poll", "webhook"] as const;

/** The events/list answer: what each event is, its arguments, its payload and how it can be delivered. */
export function eventDescriptors() {
  const json = (schema: z.ZodType) => z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return [
    {
      name: "order.created",
      title: "Order created",
      description:
        "Fires when an order is saved in the signed-in user's company, from create_order, submit_draft or a bulk import. " +
        "The data has the order reference, date, customer name, total and number of lines.",
      delivery: [...DELIVERY],
      inputSchema: json(orderCreatedArguments),
      payloadSchema: json(orderCreatedPayload),
    },
    {
      name: "sales.threshold_reached",
      title: "Monthly sales threshold reached",
      description:
        "Fires once when a calendar month's sales in the company first reach its monthly sales threshold (a company setting). " +
        "A good moment to build a sales report with generate_sales_report.",
      delivery: [...DELIVERY],
      inputSchema: json(thresholdReachedArguments),
      payloadSchema: json(thresholdReachedPayload),
    },
  ];
}

/** Does an occurrence match a subscription's arguments? (Arguments were validated when given.) */
export function matches(name: EventName, args: SubscriptionArguments, data: Record<string, unknown>): boolean {
  if (name === "order.created" && typeof args.min_total === "number") {
    return typeof data.total === "number" && data.total >= args.min_total;
  }
  return true;
}

/**
 * A short hint for the model, shown by list_recent_events: how an event can
 * lead to the next action (start a report task, show an order).
 */
export function nextStepFor(name: EventName, data: Record<string, unknown>): string {
  if (name === "sales.threshold_reached" && typeof data.month === "string") {
    const year = data.month.slice(0, 4);
    return `Offer to build the ${year} sales report: generate_sales_report with from_year ${year}.`;
  }
  return typeof data.order_date === "string"
    ? `Show it in the orders table: list_orders with from and to ${data.order_date}.`
    : "";
}
