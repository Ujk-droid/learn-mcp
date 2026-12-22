import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "./context";
import { tenantKey } from "./keys";

/** Per-company settings. Neon is source of truth (RLS). KV caches per-tenant key (eventual, 60s TTL). */

export const CURRENCIES = ["USD", "EUR", "GBP", "PKR", "AED", "SAR", "CAD", "AUD", "INR"] as const;

export const settingsSchema = z.object({
  currency: z.enum(CURRENCIES).describe("ISO 4217 currency code."),
  fiscalYearStartMonth: z.number().int().min(1).max(12).describe("Month the financial year starts (1=January)."),
  reorderApprovalThreshold: z.number().min(0).max(1_000_000_000).describe("PO total at/above which manager approval is required (policy hint)."),
});
export type CompanySettings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: CompanySettings = { currency: "USD", fiscalYearStartMonth: 1, reorderApprovalThreshold: 5000 };

const CACHE_TTL_SECONDS = 60;
const cacheKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "settings");

interface SettingsRow { currency: string; fiscal_year_start_month: number; reorder_approval_threshold: string }
const fromRow = (row: SettingsRow): CompanySettings => settingsSchema.parse({
  currency: row.currency,
  fiscalYearStartMonth: Number(row.fiscal_year_start_month),
  reorderApprovalThreshold: Number(row.reorder_approval_threshold),
});

const SELECT_SETTINGS = `SELECT currency, fiscal_year_start_month, reorder_approval_threshold FROM company_settings WHERE org_id = $1`;

export async function getSettings(ctx: TenantContext): Promise<{ settings: CompanySettings; source: "cache" | "database" | "defaults" }> {
  const cached = settingsSchema.safeParse(await env.TENANT_CACHE.get(cacheKey(ctx), "json"));
  if (cached.success) return { settings: cached.data, source: "cache" };
  const rows = await forTenant(ctx, (tx) => tx.query<SettingsRow>(SELECT_SETTINGS), { readOnly: true });
  const settings = rows[0] ? fromRow(rows[0]) : DEFAULT_SETTINGS;
  await env.TENANT_CACHE.put(cacheKey(ctx), JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, source: rows[0] ? "database" : "defaults" };
}

export async function updateSettings(ctx: TenantContext, changes: Partial<CompanySettings>): Promise<CompanySettings> {
  const settings = await forTenant(ctx, async (tx) => {
    const [current] = await tx.query<SettingsRow>(`${SELECT_SETTINGS} FOR UPDATE`);
    const next = settingsSchema.parse({ ...(current ? fromRow(current) : DEFAULT_SETTINGS), ...changes });
    await tx.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, reorder_approval_threshold, updated_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id) DO UPDATE SET currency=EXCLUDED.currency, fiscal_year_start_month=EXCLUDED.fiscal_year_start_month,
         reorder_approval_threshold=EXCLUDED.reorder_approval_threshold, updated_by=EXCLUDED.updated_by, updated_at=now()`,
      [next.currency, next.fiscalYearStartMonth, next.reorderApprovalThreshold, ctx.userId],
    );
    return next;
  });
  await env.TENANT_CACHE.delete(cacheKey(ctx));
  return settings;
}
