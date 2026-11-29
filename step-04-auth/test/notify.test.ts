import type { ServerNotifier } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeNotifier } from "../src/notify";

/** A notifier whose every publish throws, like a broken event bus. */
const brokenNotifier: ServerNotifier = {
  toolsChanged: () => {
    throw new Error("bus down");
  },
  promptsChanged: () => {
    throw new Error("bus down");
  },
  resourcesChanged: () => {
    throw new Error("bus down");
  },
  resourceUpdated: () => {
    throw new Error("bus down");
  },
};

describe("safeNotifier", () => {
  afterEach(() => vi.restoreAllMocks());

  it("turns a failed publish into a warning instead of an error", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = safeNotifier(brokenNotifier);

    expect(() => notify.resourcesChanged()).not.toThrow();
    expect(() => notify.resourceUpdated("note://x")).not.toThrow();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      "MCP notification failed; continuing",
      expect.objectContaining({ event: "resources_list_changed", error: "bus down" }),
    );
  });

  it("passes a working publish straight through", () => {
    const resourcesChanged = vi.fn();
    const notify = safeNotifier({ ...brokenNotifier, resourcesChanged });
    notify.resourcesChanged();
    expect(resourcesChanged).toHaveBeenCalledOnce();
  });
});
