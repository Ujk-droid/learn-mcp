import { CLIENT_CAPABILITIES_META_KEY, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Step 14: the MCP Tasks extension, the wire side.
 * Spec: https://github.com/modelcontextprotocol/ext-tasks (specification/2026-07-28/tasks.md)
 *
 * The SDK has no server-side Tasks helper yet, so this file holds what the
 * spec fixes: the extension id, the three methods' params, and the errors.
 *
 *   - The server advertises the extension in server/discover.
 *   - A client opts in PER REQUEST, in _meta's client capabilities. A
 *     server MUST NOT return a task to a client that didn't, and answers
 *     its tasks/* requests with -32021.
 *   - An unknown task id is -32602 (invalid params). Another company's id
 *     gets exactly the same error: a guessed id reveals nothing.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often a client should poll tasks/get, in ms (a hint; the spec says clients SHOULD honor it). */
export const POLL_INTERVAL_MS = 3_000;

/** Did THIS request declare the Tasks extension? (Per request: there are no sessions.) */
export function declaresTasks(envelope: unknown): boolean {
  const capabilities = (envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return typeof capabilities?.extensions?.[TASKS_EXTENSION] === "object";
}

/** -32021: the client must declare the Tasks extension to use tasks/*. */
export function missingTasksCapability(): ProtocolError {
  return new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
}

/** -32602 "Task not found": the same for a made-up id and another company's. */
export function taskNotFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

/** A refusal the caller can understand (wrong user, not an admin): also -32602, with its reason. */
export function taskRefused(message: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, message);
}

// Task ids are the Workflow instance ids: UUIDs. Anything else can't be a task here.
const taskId = z.string().max(64);

export const getTaskParams = z.looseObject({ taskId });
export const cancelTaskParams = z.looseObject({ taskId });
export const updateTaskParams = z.looseObject({
  taskId,
  // Shape per the spec's multi round-trip requests: key -> the response.
  // The SDK lifts this field out of params into ctx.mcpReq.inputResponses
  // (as for any multi round-trip request), so it is usually absent here.
  inputResponses: z.record(z.string().max(64), z.unknown()).optional(),
});

/** An elicitation response, as the client sends it in inputResponses. */
export const elicitResponse = z.looseObject({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.looseObject({ confirm: z.boolean().optional() }).optional(),
});

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
