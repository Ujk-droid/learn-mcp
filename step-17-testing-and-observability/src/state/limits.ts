import type { TenantContext } from "../tenant/context";
import { toolError } from "../tools/errors";
import { userState, WRITE_LIMIT, WRITE_WINDOW_MS } from "./user-state";

/**
 * Step 11: the per-user write limit, checked FIRST in every write tool.
 *
 * Returns null when the call may go ahead (and counts it), or a tool error
 * the model can act on: what happened, when to try again, and that trying
 * sooner won't work. A write that is later refused or fails still counts:
 * it is the hammering itself the limit stops.
 *
 * The count is per user in one company (their UserState object), exact, and
 * the same from any client. Read-only tools never call this.
 */
export async function limitWrites(tenant: TenantContext) {
  const check = await userState(tenant).checkWrite(Date.now());
  if (check.ok) return null;
  const at = new Date(check.retryAt).toISOString().slice(11, 19);
  return toolError(
    `Rate limit reached: at most ${WRITE_LIMIT} write actions per ${WRITE_WINDOW_MS / 1000} seconds for each user. ` +
      `Nothing was changed. Try again in ${check.retryAfterSeconds} second(s) (after ${at} UTC); retrying sooner will fail. ` +
      "Tell the user, and wait before the next write.",
  );
}
