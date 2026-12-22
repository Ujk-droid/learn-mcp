import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_CSS, WIDGET_SCRIPT } from "../../widgets/dist/bundle";

/**
 * MCP Apps screens (ui:// resources). Each widget is one self-contained HTML page
 * (React + ext-apps client + CSS inlined, built by scripts/build-widgets.ts).
 * A tool points at it with _meta.ui.resourceUri; the host renders it in a sandboxed
 * iframe and passes tool args/result in.
 *
 * The pages hold NO data: same bytes for every company/user. All data arrives as
 * tool results through /mcp after token + company are checked. Resources do not
 * depend on the caller (cacheable).
 */
export const WIDGETS = {
  stockTable: { name: "stock-table", uri: "ui://stockroom/stock-table.html", title: "Stock table" },
  reorderForm: { name: "reorder-form", uri: "ui://stockroom/reorder-form.html", title: "Reorder form" },
  poCard: { name: "po-card", uri: "ui://stockroom/po-card.html", title: "Purchase order" },
  dashboard: { name: "dashboard", uri: "ui://stockroom/dashboard.html", title: "Inventory dashboard" },
  // Step 20 extra: plan/usage (no checkout inside the widget).
  myPlan: { name: "my-plan", uri: "ui://stockroom/my-plan.html", title: "Plan and usage" },
} as const;

export function widgetHtml(name: string): string {
  return (
    `<!doctype html><html lang="en" data-widget="${name}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>TechExa Stockroom</title><style>${WIDGET_CSS}</style></head>` +
    `<body><div id="root"></div><script type="module">${WIDGET_SCRIPT}</script></body></html>`
  );
}

export function registerWidgetResources(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.title,
      widget.uri,
      { description: `TechExa Stockroom ${widget.title.toLowerCase()} screen (an MCP Apps widget).`, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: widgetHtml(widget.name),
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      }),
    );
  }
}
