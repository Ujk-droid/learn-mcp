import { describe, expect, it } from "vitest";
import { EVENTS_DLQ, EVENTS_QUEUE, isEventsQueue } from "../src/events/publish";
import { IMPORT_DLQ, IMPORT_QUEUE } from "../src/imports/messages";

/**
 * Step 18: one build runs in staging and production, whose queues have
 * different names. The consumer routes by the END of the name, so check that
 * both environments' names land in the right consumer and never the other's.
 */
const STAGING = {
  events: "learn-mcp-step-20-staging-events",
  eventsDlq: "learn-mcp-step-20-staging-events-dlq",
  imports: "learn-mcp-step-20-staging-order-imports",
  importsDlq: "learn-mcp-step-20-staging-order-imports-dlq",
};

describe("queue routing across environments", () => {
  it("sends both environments' events queues to the events consumer", () => {
    for (const name of [EVENTS_QUEUE, EVENTS_DLQ, STAGING.events, STAGING.eventsDlq]) {
      expect(isEventsQueue(name), name).toBe(true);
    }
  });

  it("never sends an order-imports queue to the events consumer", () => {
    for (const name of [IMPORT_QUEUE, IMPORT_DLQ, STAGING.imports, STAGING.importsDlq]) {
      expect(isEventsQueue(name), name).toBe(false);
    }
  });

  it("treats exactly the dead-letter queues as dead-letter queues", () => {
    const dlqs = [EVENTS_DLQ, IMPORT_DLQ, STAGING.eventsDlq, STAGING.importsDlq];
    const live = [EVENTS_QUEUE, IMPORT_QUEUE, STAGING.events, STAGING.imports];
    for (const name of dlqs) expect(name.endsWith("-dlq"), name).toBe(true);
    for (const name of live) expect(name.endsWith("-dlq"), name).toBe(false);
  });
});
