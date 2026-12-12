import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { limitWrites } from "../state/limits";
import { type Draft, MAX_DRAFT_ITEMS, userState } from "../state/user-state";
import type { TenantContext } from "../tenant/context";
import { customerEmailSchema, orderItemsSchema, orderOutputSchema, orderRefSchema, orderText, recordOrder } from "./create-order";
import { toolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { confirmationFields, confirmDestructive, withConfirmation } from "../security/confirm";

/**
 * Step 11: a draft order built over several messages, kept in the user's own
 * UserState Durable Object (src/state/user-state.ts), then submitted to Neon.
 *
 *   add_to_draft  -> view_draft -> ... -> submit_draft   (or clear_draft)
 *
 * None of these tools takes a company or user id: the object is named from
 * the verified token (userState), so a user only ever sees their own draft,
 * in the company they connected to. Prices are not in the draft: submit_draft
 * prices every line from the catalog, through the same recordOrder as
 * create_order.
 */

const draftSchema = z.object({
  customer_email: z.string().nullable().describe("The customer the order is for, or null if not set yet."),
  order_ref: z.string().nullable(),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  updated_at: z.string().nullable().describe("When the draft last changed (UTC). Untouched drafts are cleared after 24 hours."),
});
type DraftView = z.infer<typeof draftSchema>;

const EMPTY: DraftView = { customer_email: null, order_ref: null, items: [], updated_at: null };

const view = (draft: Draft | null): DraftView =>
  draft
    ? {
        customer_email: draft.customer_email ?? null,
        order_ref: draft.order_ref ?? null,
        items: draft.items,
        updated_at: new Date(draft.updatedAt).toISOString(),
      }
    : EMPTY;

function describeDraft(draft: DraftView): string {
  if (draft.items.length === 0 && !draft.customer_email) return "The draft order is empty.";
  const lines = draft.items.length === 0 ? "(no products yet)" : draft.items.map((i) => `${i.quantity} x ${i.product}`).join("\n");
  return (
    `Draft order for ${draft.customer_email ?? "(no customer yet)"}${draft.order_ref ? `, reference ${draft.order_ref}` : ""}:\n${lines}\n` +
    "Prices are taken from the catalog when it is submitted."
  );
}

const addSchema = z
  .strictObject({
    customer_email: customerEmailSchema
      .optional()
      .describe("The customer's email address as stored for them. Sets or replaces the draft's customer."),
    order_ref: orderRefSchema.optional().describe("A reference for the order, e.g. 'PO-2291'. Sets or replaces it. Omit to have one generated."),
    items: orderItemsSchema
      .optional()
      .describe(`Products and quantities to ADD (1 to ${MAX_DRAFT_ITEMS}). A product already in the draft gets the extra quantity.`),
  })
  .refine((change) => Object.keys(change).length > 0, "Give a customer, a reference or items to add.");

const WRITE = { readOnlyHint: false, openWorldHint: false } as const;

export function registerDraftTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to my draft order",
      description:
        "Adds products to the signed-in user's draft order, and sets its customer or reference. The draft is kept between messages " +
        "(for 24 hours after the last change), so use it when the user builds an order over several messages. Quantities ADD up: " +
        "adding 5 of a product already in the draft at 10 makes 15. Nothing is ordered until submit_draft. " +
        "For an order given all at once, use create_order; to let the user fill in a form, use open_order_form.",
      inputSchema: plainSchema(addSchema),
      outputSchema: plainSchema(draftSchema),
      // Not idempotent: calling it twice adds the quantities twice.
      annotations: { ...WRITE, destructiveHint: false, idempotentHint: false },
    },
    async (change) => {
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      const result = await userState(tenant).addToDraft(change, Date.now());
      if (!result.ok) return toolError(result.message);
      const draft = view(result.draft);
      return { content: [{ type: "text", text: `Added. ${describeDraft(draft)}` }], structuredContent: draft };
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View my draft order",
      description:
        "Shows the signed-in user's draft order: its customer, reference and products with quantities. " +
        "Use it before submit_draft, so the user can check the order.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(draftSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const draft = view(await userState(tenant).getDraft());
      return { content: [{ type: "text", text: describeDraft(draft) }], structuredContent: draft };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear my draft order",
      description:
        "Throws away the signed-in user's draft order without ordering anything. It can't be undone, so the user must confirm by typing CLEAR: " +
        "the first call asks (a form, or a confirmation_token to send back with what the user typed). " +
        "Saved orders are never affected.",
      inputSchema: plainSchema(z.strictObject({ ...confirmationFields })),
      outputSchema: plainSchema(withConfirmation(z.object({ cleared: z.boolean().describe("false if there was no draft.") }))),
      // Destructive (the draft is gone), but a second call changes nothing more.
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    async (args, ctx) => {
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      const draft = await userState(tenant).getDraft();
      if (!draft) return { content: [{ type: "text", text: "There was no draft order to clear." }], structuredContent: { cleared: false } };
      // Step 16: the USER confirms by typing CLEAR. Bound to this draft's version, so a draft changed meanwhile asks again.
      const check = await confirmDestructive(ctx, {
        tool: "clear_draft",
        args: { ...args, draft: `${draft.draftId}:${draft.version}` },
        summary: `Your draft order with ${draft.items.length} product line(s) will be thrown away. Nothing will be ordered.`,
        word: "CLEAR",
      });
      if (!check.confirmed) return check.result;
      const cleared = await userState(tenant).clearDraft({ draftId: draft.draftId, version: draft.version });
      const text = cleared ? "The draft order was cleared. Nothing was ordered." : "There was no draft order to clear.";
      return { content: [{ type: "text", text }], structuredContent: { cleared } };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit my draft order",
      description:
        "Turns the signed-in user's draft order into a real order for their company, priced from the catalog, then clears the draft. " +
        "Show the user the draft (view_draft) and confirm before calling it. If the draft has an unknown customer or product, " +
        "nothing is ordered and the draft is kept so it can be fixed. Safe to retry: a draft is never ordered twice.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(orderOutputSchema.extend({ already_submitted: z.boolean().describe("true if this draft had already been ordered.") })),
      // Adds an order, never changes or removes one. Idempotent: the draft's id
      // is stored with the order (orders.draft_id), so a retry returns the same order.
      annotations: { ...WRITE, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const limited = await limitWrites(tenant);
      if (limited) return limited;

      const state = userState(tenant);
      const draft = await state.getDraft();
      if (!draft || draft.items.length === 0) return toolError("The draft order has no products. Add some with add_to_draft first.");
      if (!draft.customer_email) return toolError("The draft order has no customer. Set one with add_to_draft (customer_email) first.");

      // Neon is the source of truth: the order is saved (or found, on a retry) first...
      const recorded = await recordOrder(
        tenant,
        { customer_email: draft.customer_email, items: draft.items, order_ref: draft.order_ref },
        { draftId: draft.draftId },
      );
      if (!recorded.ok) return recorded.error; // nothing ordered; the draft is kept to fix

      // ...and only then is the draft cleared, if nobody changed it meanwhile.
      const cleared = await state.clearDraft({ draftId: draft.draftId, version: draft.version });
      const order = { ...recorded.order, already_submitted: recorded.alreadySubmitted };
      const text =
        (recorded.alreadySubmitted ? "This draft had already been ordered; here is that order (nothing new was created).\n" : "") +
        orderText(recorded.order) +
        (cleared ? "\nThe draft is now empty." : "\nThe draft changed while it was being submitted, so it was kept: check it with view_draft.");
      return { content: [{ type: "text", text }], structuredContent: order };
    },
  );
}
