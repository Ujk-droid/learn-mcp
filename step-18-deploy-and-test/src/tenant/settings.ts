import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "./context";
import { tenantKey } from "./keys";

/**
 * Per-company settings (book lesson 19.11): each company's own rules as
 * data. Neon (company_settings, migration 0008) is the source of truth,
 * under row-level security like every business table. Workers KV caches the
 * row under org:<orgId>:settings, a tenant-scoped key, so one company's
 * cached settings can never be served to another.
 */

/** The currencies Stockroom supports. Extend the list, not the column. */
export const CURRENCIES = ["GBP", "USD", "EUR", "PKR", "AED", "SAR", "CAD", "AUD", "INR"] as const;

export const settingsSchema = z.object({
  currency: z.enum(CURRENCIES).describe("ISO 4217 currency code for amounts, e.g. GBP."),
  fiscalYearStartMonth: z.number().int().min(1).max(12).describe("Month the financial year starts, 1 = January."),
  salesThreshold: z.number().min(0).max(1_000_000_000).describe("An order at or above this total counts as a large order."),
  // Step 15: the sales.threshold_reached event fires when a month's sales first reach this.
  monthlySalesThreshold: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .describe("When a calendar month's sales first reach this total, a sales.threshold_reached event is sent."),
});
export type CompanySettings = z.infer<typeof settingsSchema>;

/** What a company gets before an admin changes anything. */
export const DEFAULT_SETTINGS: CompanySettings = { currency: "GBP", fiscalYearStartMonth: 1, salesThreshold: 1000, monthlySalesThreshold: 10000 };

/**
 * How long a cached copy may live: KV's minimum, one minute. KV is
 * eventually consistent: an update deletes the entry, but another
 * Cloudflare location may still serve its copy for up to about a minute, and
 * a read that raced the update could re-cache the old row. The short TTL
 * bounds both. Fine for settings; never use KV for anything that must be
 * exact (balances, permissions).
 */
const CACHE_TTL_SECONDS = 60;

const cacheKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "settings");

interface SettingsRow {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: string; // numeric comes back as text, so money keeps its cents
  monthly_sales_threshold: string | null; // step 15; NULL = the default
}

const fromRow = (row: SettingsRow): CompanySettings =>
  settingsSchema.parse({
    currency: row.currency,
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    salesThreshold: Number(row.sales_threshold),
    monthlySalesThreshold: row.monthly_sales_threshold === null ? DEFAULT_SETTINGS.monthlySalesThreshold : Number(row.monthly_sales_threshold),
  });

const SELECT_SETTINGS = `SELECT currency, fiscal_year_start_month, sales_threshold, monthly_sales_threshold
                           FROM company_settings
                          WHERE org_id = $1`;

/** The company's settings: from the cache if it has a valid copy, else from Neon (then cached). */
export async function getSettings(ctx: TenantContext): Promise<{ settings: CompanySettings; source: "cache" | "database" | "defaults" }> {
  // A cached value is still checked: a malformed or old-shaped entry is a miss, never trusted.
  const cached = settingsSchema.safeParse(await env.TENANT_CACHE.get(cacheKey(ctx), "json"));
  if (cached.success) return { settings: cached.data, source: "cache" };

  const rows = await forTenant(ctx, (tx) => tx.query<SettingsRow>(SELECT_SETTINGS), { readOnly: true });
  const settings = rows[0] ? fromRow(rows[0]) : DEFAULT_SETTINGS;
  await env.TENANT_CACHE.put(cacheKey(ctx), JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, source: rows[0] ? "database" : "defaults" };
}

/**
 * Changes some settings and keeps the rest, in one transaction, then drops
 * the cached copy. Callers check the role first (admins only).
 */
export async function updateSettings(ctx: TenantContext, changes: Partial<CompanySettings>): Promise<CompanySettings> {
  const settings = await forTenant(ctx, async (tx) => {
    // FOR UPDATE: two admins saving at once take turns, so neither change is lost.
    const [current] = await tx.query<SettingsRow>(`${SELECT_SETTINGS} FOR UPDATE`);
    const next = settingsSchema.parse({ ...(current ? fromRow(current) : DEFAULT_SETTINGS), ...changes });
    await tx.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_threshold, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id) DO UPDATE
         SET currency = EXCLUDED.currency,
             fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
             sales_threshold = EXCLUDED.sales_threshold,
             monthly_sales_threshold = EXCLUDED.monthly_sales_threshold,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
      [next.currency, next.fiscalYearStartMonth, next.salesThreshold, next.monthlySalesThreshold, ctx.userId],
    );
    return next;
  });
  // After COMMIT, never before: deleting first could let a reader re-cache the old row.
  await env.TENANT_CACHE.delete(cacheKey(ctx));
  return settings;
}
