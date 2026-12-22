import { DurableObject, env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";

/**
 * Step 20: CompanyUsage, one Durable Object per COMPANY (named
 * org:<orgId> by tenantObjectName, from the verified company id, never
 * from tool input), counting that company's tool calls this month.
 *
 * Why a Durable Object: one object handles one call at a time, and the
 * count lives in its own SQLite storage, read and written synchronously
 * inside consume(). So twenty calls arriving at once are counted one after
 * another, and none can slip past the limit between a read and a write.
 * One company's object never sees another company's calls.
 *
 * Not a business database: only counts, per calendar month (UTC). The plan
 * and its limit come from Neon (src/tenant/plan.ts) and are passed in.
 */

export interface UsageCheck {
  ok: boolean;
  /** Units used this month, AFTER this call if it was allowed. */
  used: number;
  limit: number;
  month: string;
}

export class CompanyUsage extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS usage (month TEXT PRIMARY KEY, used INTEGER NOT NULL)");
  }

  private usedIn(month: string): number {
    const row = this.ctx.storage.sql.exec<{ used: number }>("SELECT used FROM usage WHERE month = ?", month).toArray()[0];
    return row?.used ?? 0;
  }

  /** Adds `units` if that stays within `limit`; otherwise changes nothing. */
  consume(month: string, units: number, limit: number): UsageCheck {
    const used = this.usedIn(month);
    if (used + units > limit) return { ok: false, used, limit, month };
    this.ctx.storage.sql.exec(
      "INSERT INTO usage (month, used) VALUES (?, ?) ON CONFLICT (month) DO UPDATE SET used = used + excluded.used",
      month,
      units,
    );
    return { ok: true, used: used + units, limit, month };
  }

  /** This month's count, without changing it (get_my_plan). */
  peek(month: string): number {
    return this.usedIn(month);
  }
}

/** The calendar month a call counts in, UTC: "2026-12". */
export const currentMonth = (now = new Date()): string => now.toISOString().slice(0, 7);

/** The first day of next month, when the count starts again. */
export const resetsOn = (now = new Date()): string => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);

/** The company's usage object, named from the VERIFIED company id. */
export function companyUsage(tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<CompanyUsage> {
  return env.COMPANY_USAGE.getByName(tenantObjectName(tenant, "company"));
}
