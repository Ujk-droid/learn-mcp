import type { ServerNotifier } from "@modelcontextprotocol/server";

/**
 * Wraps the handler's notifier so a failed publish can never fail the tool
 * that triggered it. A list-changed notification is a hint (clients can
 * always re-list), but the create or delete is the user's real work, so a
 * notification problem is logged as a warning and the tool carries on.
 *
 * This catches errors thrown while publishing. It can't catch a failure that
 * happens later on the listening side: the SDK queues the event on the listen
 * stream without error, but that stream belongs to another request, so the
 * Workers runtime refuses when it streams it out. That error is raised in the
 * runtime's response pipe, outside any code we control (see index.ts).
 */
export function safeNotifier(notify: ServerNotifier): ServerNotifier {
  const guard =
    (event: string, publish: () => void) =>
    (): void => {
      try {
        publish();
      } catch (error) {
        console.warn("MCP notification failed; continuing", {
          event,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

  return {
    toolsChanged: guard("tools_list_changed", () => notify.toolsChanged()),
    promptsChanged: guard("prompts_list_changed", () => notify.promptsChanged()),
    resourcesChanged: guard("resources_list_changed", () => notify.resourcesChanged()),
    resourceUpdated: (uri: string) => guard("resource_updated", () => notify.resourceUpdated(uri))(),
  };
}
