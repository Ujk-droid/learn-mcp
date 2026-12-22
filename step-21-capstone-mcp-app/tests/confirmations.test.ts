import { CLIENT_CAPABILITIES_META_KEY, type AuthInfo, type ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { argsHash, confirmCodec, confirmDestructive, CONFIRM_KEY, type ConfirmPayload } from "../src/security/confirm";
import { withTenant, type TenantContext } from "../src/tenant/context";

function tenant(orgId: string, userId: string): TenantContext {
  return { orgId, userId, role: "manager", tier: "shared", database: null, clientId: "client.example", requestId: "req-1" };
}

interface ContextOptions {
  elicitation?: boolean;
  responses?: Record<string, unknown>;
}

function contextFor(who: TenantContext, echoed?: ConfirmPayload, options: ContextOptions = {}): ServerContext {
  const envelope: Record<string, unknown> = options.elicitation
    ? { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } }
    : {};
  return {
    http: { authInfo: withTenant({} as Omit<AuthInfo, "extra">, who) },
    mcpReq: { envelope, requestState: () => echoed, inputResponses: options.responses ?? {} },
  } as unknown as ServerContext;
}

const alice = tenant("orgAlpha01", "userAlice01");
const bob = tenant("orgBeta002", "userBob002");
const request = { tool: "remove_member", args: { email: "amna@example.com" }, summary: "Remove amna@example.com.", word: "amna@example.com" };

const stockArgs = { product_id: 42, movement_type: "in", quantity: 10, reason: "restock" };
const stockRequest = {
  tool: "record_stock_movement",
  args: stockArgs,
  summary: "Record 10 units into product 42.",
  word: "RECORD",
};
const poArgs = { po_id: 77 };
const poRequest = { tool: "send_purchase_order", args: poArgs, summary: "Send purchase order 77 to its supplier.", word: "SEND" };

async function payloadFor(tool: string, args: Record<string, unknown>): Promise<ConfirmPayload> {
  return { tool, args: await argsHash(args) };
}

function accepted(word: string): Record<string, unknown> {
  return { [CONFIRM_KEY]: { action: "accept", content: { confirm_text: word } } };
}

function inputRequired(result: unknown) {
  return result as {
    resultType: string;
    requestState?: string;
    inputRequests?: Record<string, { method?: string; params?: { message?: string } }>;
  };
}

describe("confirmation seals", () => {
  it("hashes only the action being confirmed", async () => {
    const first = await argsHash({ email: "amna@example.com", confirmation_token: "x", confirm_text: "anything" });
    const second = await argsHash({ email: "amna@example.com" });
    expect(first).toBe(second);
    expect(await argsHash({ email: "other@example.com" })).not.toBe(first);
  });

  it("verifies a state for the company and user that minted it, and nobody else", async () => {
    const codec = confirmCodec();
    expect(codec).not.toBeNull();
    const payload: ConfirmPayload = { tool: "remove_member", args: await argsHash(request.args) };
    const state = await codec!.mint(payload, contextFor(alice));

    await expect(codec!.verify(state, contextFor(alice))).resolves.toEqual(payload);
    await expect(codec!.verify(state, contextFor(bob))).rejects.toThrow();
    await expect(codec!.verify(`${state}tampered`, contextFor(alice))).rejects.toThrow();
  });

  it("asks first, then accepts the exact word from the same user", async () => {
    const first = await confirmDestructive(contextFor(alice), request);
    expect(first.confirmed).toBe(false);
    if (first.confirmed) throw new Error("expected a confirmation request");
    const structured = first.result.structuredContent as Record<string, unknown> | undefined;
    const ask = structured?.needs_confirmation as { confirmation_token: string; confirm_with: string } | undefined;
    expect(ask?.confirm_with).toBe(request.word);

    const accepted = await confirmDestructive(contextFor(alice), {
      ...request,
      args: { ...request.args, confirmation_token: ask!.confirmation_token, confirm_text: "  AMNA@example.com  " },
    });
    expect(accepted.confirmed).toBe(true);
  });

  it("refuses a wrong word, another user's token, and changed arguments", async () => {
    const first = await confirmDestructive(contextFor(alice), request);
    if (first.confirmed) throw new Error("expected a confirmation request");
    const structured = first.result.structuredContent as Record<string, unknown> | undefined;
    const ask = structured?.needs_confirmation as { confirmation_token: string } | undefined;

    for (const { who, args } of [
      { who: alice, args: { ...request.args, confirmation_token: ask!.confirmation_token, confirm_text: "REMOVE" } },
      { who: bob, args: { ...request.args, confirmation_token: ask!.confirmation_token, confirm_text: request.word } },
      { who: alice, args: { email: "other@example.com", confirmation_token: ask!.confirmation_token, confirm_text: request.word } },
    ]) {
      const outcome = await confirmDestructive(contextFor(who), { ...request, args });
      expect(outcome.confirmed).toBe(false);
    }
  });

  it("asks record_stock_movement through elicitation with a sealed state, then accepts the typed word", async () => {
    const first = await confirmDestructive(contextFor(alice, undefined, { elicitation: true }), stockRequest);
    expect(first.confirmed).toBe(false);
    if (first.confirmed) throw new Error("expected an elicitation request");
    const asked = inputRequired(first.result);
    expect(asked.resultType).toBe("input_required");
    expect(asked.requestState).toBeTruthy();
    expect(asked.inputRequests?.[CONFIRM_KEY]?.method).toBe("elicitation/create");
    expect(asked.inputRequests?.[CONFIRM_KEY]?.params?.message).toContain(stockRequest.word);

    const codec = confirmCodec()!;
    const echoed = await codec.verify(asked.requestState!, contextFor(alice));
    expect(echoed).toEqual(await payloadFor(stockRequest.tool, stockArgs));

    const acceptedOutcome = await confirmDestructive(
      contextFor(alice, echoed, { elicitation: true, responses: accepted("  record  ") }),
      stockRequest,
    );
    expect(acceptedOutcome.confirmed).toBe(true);
  });

  it("refuses declined, wrong-word and changed-argument elicitation retries for stock movements", async () => {
    const echoed = await payloadFor(stockRequest.tool, stockArgs);
    const declined = await confirmDestructive(
      contextFor(alice, echoed, { elicitation: true, responses: { [CONFIRM_KEY]: { action: "decline" } } }),
      stockRequest,
    );
    expect(declined.confirmed).toBe(false);

    const wrongWord = await confirmDestructive(
      contextFor(alice, echoed, { elicitation: true, responses: accepted("NO") }),
      stockRequest,
    );
    expect(wrongWord.confirmed).toBe(false);

    const changedArgs = await confirmDestructive(
      contextFor(alice, echoed, { elicitation: true, responses: accepted(stockRequest.word) }),
      { ...stockRequest, args: { ...stockArgs, quantity: 11 } },
    );
    expect(changedArgs.confirmed).toBe(false);
  });

  it("binds send_purchase_order elicitation to one company, user, tool and argument set", async () => {
    const first = await confirmDestructive(contextFor(alice, undefined, { elicitation: true }), poRequest);
    if (first.confirmed) throw new Error("expected an elicitation request");
    const asked = inputRequired(first.result);
    expect(asked.inputRequests?.[CONFIRM_KEY]?.params?.message).toContain(poRequest.word);

    const codec = confirmCodec()!;
    const echoed = await codec.verify(asked.requestState!, contextFor(alice));
    expect(echoed).toEqual(await payloadFor(poRequest.tool, poArgs));
    await expect(codec.verify(asked.requestState!, contextFor(bob))).rejects.toThrow();

    const acceptedOutcome = await confirmDestructive(
      contextFor(alice, echoed, { elicitation: true, responses: accepted(poRequest.word) }),
      poRequest,
    );
    expect(acceptedOutcome.confirmed).toBe(true);

    const wrongTool = await confirmDestructive(
      contextFor(alice, echoed, { elicitation: true, responses: accepted(stockRequest.word) }),
      { ...stockRequest, word: poRequest.word },
    );
    expect(wrongTool.confirmed).toBe(false);
  });
});
