import { McpServer } from "@modelcontextprotocol/server";
import { attachSkills } from "./skills/source";
import type { TenantContext } from "./tenant/context";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompanyTools } from "./tools/company";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerDraftTools } from "./tools/drafts";
import { registerImportTools } from "./tools/imports";
import { registerReportTools } from "./tools/reports";
import { attachTasks } from "./tasks/handlers";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerSalesDashboard } from "./tools/sales-dashboard";
import { registerBillingTools } from "./tools/billing";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerOrderForm } from "./tools/order-form";
import { registerPlaybookTool } from "./tools/playbook";
import { registerSearchTools } from "./tools/search";
import { registerWidgetResources } from "./widgets/resources";
import { verifyRequestState } from "./security/confirm";
import { guardTools } from "./security/guard";
import { registerEventTools } from "./tools/events";
import { attachEvents } from "./events/handlers";

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in caller.
 *
 * createMcpHandler calls this factory on every request, so nothing here
 * outlives the request that triggered it. The sales data lives in Neon (see
 * db/client.ts), never in memory.
 *
 * `tenant` is the verified caller (see tenant.ts). Every handler that
 * touches data gets the company from here, never from its own arguments.
 *
 * Step 05 replaced the KV notes tools, note resources and the summarize
 * prompt with read-only sales tools. Step 06 adds paged and summary reads
 * and the first write (create_order). Every sales tool reaches Neon only
 * through forTenant (db/client.ts): Hyperdrive, the connector role, one
 * transaction with the company set, and row-level security behind it.
 */
export function createServer(tenant: TenantContext): McpServer {
  // Step 16: any echoed requestState (a destructive tool's confirmation) is
  // checked by the SDK BEFORE the tool runs: a changed, expired or other
  // user's state is refused with -32602 (src/security/confirm.ts).
  const server = new McpServer(
    { name: "stockroom-sales-assistant", version: "0.20.0" },
    { requestState: { verify: verifyRequestState } },
  );

  // Step 16: scopes per tool, untrusted-text marking and the audit log, for
  // every tool registered below (src/security/guard.ts). FIRST, so none is missed.
  guardTools(server, tenant);

  // Sales tools: fixed SQL, scoped to the caller's company.
  registerDescribeSchema(server, tenant);
  registerAnswerBusinessQuestion(server, tenant);
  registerCompareDesigns(server, tenant);
  registerListOrders(server, tenant);
  registerGetSalesSummary(server, tenant);
  // Step 19: the dashboard built from the user's intent (generative UI).
  registerSalesDashboard(server, tenant);
  registerCreateOrder(server, tenant);

  // Step 09: the MCP Apps screens. list_orders and get_sales_summary point
  // at the orders table and the sales chart; open_order_form opens the order
  // form, which calls create_order when the user submits.
  registerWidgetResources(server);
  registerOrderForm(server, tenant);

  // Step 08: search by meaning (policies and product descriptions), and
  // the admin tool that loads a policy. Same forTenant, same RLS.
  registerSearchTools(server, tenant);

  // Company tools: members from step 04, and step 07's companies,
  // settings, invitations and removals (D1 and Neon, admin checks inside).
  registerListCompanyMembers(server, tenant);
  registerCompanyTools(server, tenant);

  // Step 10: Skills over MCP. The shared monthly-sales-review skill and THIS
  // company's company-playbook skill, plus the admin tool that edits the
  // playbook. Attached before the handler connects the server.
  registerPlaybookTool(server, tenant);
  attachSkills(server, tenant);

  // Step 11: a draft order built over several messages, kept in the user's
  // own UserState Durable Object. Every write tool (these and the ones above)
  // checks the user's rate limit there first (src/state/limits.ts). The
  // server itself still keeps nothing between requests.
  registerDraftTools(server, tenant);

  // Step 12: background order imports. bulk_import_orders queues the rows and
  // answers at once; the Worker's queue() handler (index.ts) writes them, and
  // get_import_status reads the progress back from Neon.
  registerImportTools(server, tenant);

  // Step 13: year-end sales reports as a durable Workflow. start_sales_report
  // starts a run and answers at once; get_report_status follows it; an admin's
  // approve_report sends the event its last step waits for.
  registerReportTools(server, tenant);

  // Step 14: the MCP Tasks extension. generate_sales_report answers a
  // client that declares it with a task handle; tasks/get, tasks/update and
  // tasks/cancel follow, answer and stop that task (the Workflow run).
  attachTasks(server, tenant);
  // Step 15: the Events extension (events/list, poll, subscribe, unsubscribe)
  // and its fallback tool for clients that don't support it yet.
  attachEvents(server, tenant);
  registerEventTools(server, tenant);

  // Step 20: the company's plan and upgrades (Stripe, outside the chat).
  // Every OTHER tool is checked against the plan by the guard (billingGate).
  registerBillingTools(server, tenant);

  return server;
}
