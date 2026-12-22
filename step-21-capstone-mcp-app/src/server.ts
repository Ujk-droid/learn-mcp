import { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant/context";
import { registerBillingTools } from "./tools/billing";
import { registerCompanyTools } from "./tools/company";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerInventoryTools } from "./tools/inventory";
import { registerSupplierTools } from "./tools/suppliers";
import { registerPurchaseOrderTools } from "./tools/purchase-orders";
import { registerDashboardTool } from "./tools/dashboard";
import { registerWidgetResources } from "./widgets/resources";
import { verifyRequestState } from "./security/confirm";
import { guardTools } from "./security/guard";

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in caller.
 *
 * createMcpHandler calls this factory on every request, so nothing here
 * outlives the request. Business data lives in Neon (db/client.ts), never in memory.
 *
 * `tenant` is the verified caller (tenant/context.ts). Every handler that touches
 * data gets the company from here, never from tool input. forTenant() is the ONLY
 * way into Neon: connector role, one transaction, app.tenant_id set per tx (RLS).
 */
export function createServer(tenant: TenantContext): McpServer {
  // Step 16: any echoed requestState (a destructive tool's confirmation) is
  // checked BEFORE the tool runs; a changed/expired/other-user state is refused (-32602).
  const server = new McpServer(
    { name: "techexa-stockroom", version: "0.21.0" },
    { requestState: { verify: verifyRequestState } },
  );

  // Scopes, untrusted-text marking, audit log, and the plan/usage gate for EVERY
  // tool registered below. FIRST, so none is missed.
  guardTools(server, tenant);

  // Core inventory & purchasing tools (tenant-scoped, Zod-validated, annotated).
  registerInventoryTools(server, tenant);
  registerSupplierTools(server, tenant);
  registerPurchaseOrderTools(server, tenant);

  // Intent-driven KPI dashboard widget + its backing tool.
  registerWidgetResources(server);
  registerDashboardTool(server, tenant);

  // Company/manager tools (membership/role re-checked from D1 per request).
  registerListCompanyMembers(server, tenant);
  registerCompanyTools(server, tenant);

  // Step 20 (extra b): plan + usage (Stripe test mode), never charged/blocked by the limit.
  registerBillingTools(server, tenant);

  return server;
}
