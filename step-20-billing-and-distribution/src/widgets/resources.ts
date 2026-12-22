import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_CSS, WIDGET_SCRIPT } from "../../widgets/dist/bundle";

/**
 * Step 09: the MCP Apps screens (book lessons 20.3 and 20.6).
 *
 * Each widget is a ui:// RESOURCE: one self-contained HTML page (React, the
 * ext-apps client and the CSS inlined, built by scripts/build-widgets.ts).
 * A tool points at it with _meta.ui.resourceUri; the host reads it, draws it
 * in a sandboxed iframe, and passes the tool's arguments and result in.
 *
 * The pages hold NO data: they are the same bytes for every company and
 * every user. All data arrives as tool results, through /mcp, after the
 * token and the company have been checked. So these resources don't depend
 * on the caller, and any cache may keep them.
 */
export const WIDGETS = {
  ordersTable: { name: "orders-table", uri: "ui://stockroom/orders-table.html", title: "Orders table" },
  salesChart: { name: "sales-chart", uri: "ui://stockroom/sales-chart.html", title: "Sales chart" },
  orderForm: { name: "order-form", uri: "ui://stockroom/order-form.html", title: "Order form" },
  // Step 14: a report run's progress, then the finished report.
  taskStatus: { name: "task-status", uri: "ui://stockroom/task-status.html", title: "Report status" },
  // Step 19: the intent-driven dashboard, drawn from panels (widgets/lib/).
  dashboard: { name: "dashboard", uri: "ui://stockroom/dashboard.html", title: "Sales dashboard" },
  // Step 20: the company's plan and this month's usage (no checkout inside).
  myPlan: { name: "my-plan", uri: "ui://stockroom/my-plan.html", title: "Plan and usage" },
} as const;

/** The page for one widget: the shared script, told which screen to draw. */
export function widgetHtml(name: string): string {
  return (
    `<!doctype html><html lang="en" data-widget="${name}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>Stockroom</title><style>${WIDGET_CSS}</style></head>` +
    `<body><div id="root"></div><script type="module">${WIDGET_SCRIPT}</script></body></html>`
  );
}

export function registerWidgetResources(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.title,
      widget.uri,
      { description: `Stockroom's ${widget.title.toLowerCase()} screen (an MCP Apps widget).`, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: widgetHtml(widget.name),
            // No csp domains: the page loads nothing from outside, and the
            // host's default policy blocks every outside origin.
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      }),
    );
  }
}
