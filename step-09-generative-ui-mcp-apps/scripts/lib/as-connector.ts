/**
 * For the Node scripts (npm run embed, npm run eval:retrieval): act as the
 * CONNECTOR role, for one company at a time, exactly as forTenant does in
 * the Worker.
 *
 * The scripts connect as the OWNER (the only string kept on your machine),
 * then, inside a transaction:
 *   SET LOCAL ROLE stockroom_app          -- become the connector (0005 lets the owner)
 *   SELECT set_config('app.tenant_id', $1, true)
 * so every statement runs under the same row-level security the Worker gets,
 * and a mistake can't write into another company. Both settings end with
 * the transaction.
 */
import type { ClientBase } from "pg";
import type { TenantQuery } from "../../src/search/policies.ts";

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Sets the company for the rest of this transaction (call again to switch). Returns a query with it bound as $1. */
export async function actAs(db: ClientBase, orgId: string): Promise<TenantQuery> {
  if (!ORG_ID.test(orgId)) throw new Error("Company ids may only contain letters, digits, '-' and '_'.");
  await db.query("SET LOCAL ROLE stockroom_app");
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  return async (sql, params = []) => (await db.query(sql, [orgId, ...params])).rows;
}

/** Runs `fn` as the connector for one company, in one transaction: committed, or rolled back on any error. */
export async function asConnector<T>(db: ClientBase, orgId: string, fn: (query: TenantQuery) => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    const result = await fn(await actAs(db, orgId));
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
