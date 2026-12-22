import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS, widgetHtml } from "../src/widgets/resources";
import { callRefused, connect, newUser, ORIGIN, rpcOk } from "./helpers";

/**
 * Step 09, the parts that need no database: which tools point at which
 * screen, the ui:// resources themselves, and the new open_order_form's
 * definition. What the screens SHOW (one company's data only) is in
 * tenancy/widgets-isolation.test.ts.
 */

const MCP_APP_MIME = "text/html;profile=mcp-app";

interface ToolEntry {
  name: string;
  annotations?: Record<string, boolean>;
  _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string };
}

describe("MCP Apps widgets", () => {
  let token: string;

  beforeAll(async () => {
    await exports.default.fetch(`${ORIGIN}/`);
    token = await connect(newUser("Hira"));
  }, 120_000);

  it("links the table, the chart and the form to their tools, and no other tool", async () => {
    const { tools } = await rpcOk<{ tools: ToolEntry[] }>(token, "tools/list");
    const linked = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(linked).toEqual({
      list_orders: WIDGETS.ordersTable.uri,
      get_sales_summary: WIDGETS.salesChart.uri,
      open_order_form: WIDGETS.orderForm.uri,
      // Step 14: the TaskStatus screen.
      get_report_status: WIDGETS.taskStatus.uri,
      generate_sales_report: WIDGETS.taskStatus.uri,
      // Step 19/20: the dashboard and plan screens.
      show_sales_dashboard: WIDGETS.dashboard.uri,
      get_my_plan: WIDGETS.myPlan.uri,
    });
    // registerAppTool also fills the older key, for hosts that only read that one.
    expect(tools.find((t) => t.name === "list_orders")?._meta?.["ui/resourceUri"]).toBe(WIDGETS.ordersTable.uri);
  });

  it("open_order_form only reads, and says it opens a form", async () => {
    const { tools } = await rpcOk<{ tools: (ToolEntry & { description: string })[] }>(token, "tools/list");
    const form = tools.find((t) => t.name === "open_order_form");
    expect(form?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(form?.description).toContain("ORDER FORM");
    // create_order keeps writing; the form calls it, so it must stay callable by the app.
    expect(tools.find((t) => t.name === "create_order")?.annotations).toMatchObject({ readOnlyHint: false });
  });

  it("lists every ui:// resource (four from step 14) with the MCP Apps MIME type", async () => {
    const { resources } = await rpcOk<{ resources: { uri: string; mimeType?: string }[] }>(token, "resources/list");
    const widgets = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(widgets.map((r) => r.uri).sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const r of widgets) expect(r.mimeType).toBe(MCP_APP_MIME);
  });

  it.each(Object.values(WIDGETS))("serves $uri as one self-contained page", async (widget) => {
    const { contents } = await rpcOk<{ contents: { uri: string; mimeType: string; text: string }[] }>(token, "resources/read", { uri: widget.uri });
    expect(contents).toHaveLength(1);
    const page = contents[0]!;
    expect(page.mimeType).toBe(MCP_APP_MIME);
    expect(page.text).toBe(widgetHtml(widget.name));
    expect(page.text).toContain(`data-widget="${widget.name}"`);
    expect(page.text).toContain('<div id="root"></div>');
    // Everything is inline: no script, stylesheet or image fetched from anywhere.
    expect(page.text).not.toMatch(/<script[^>]+\bsrc=/i);
    expect(page.text).not.toMatch(/<link[^>]+\bhref=/i);
    expect(page.text).not.toMatch(/<img[^>]+\bsrc=["']https?:/i);
    // The inline script can't be cut short by a "</script" inside the code.
    expect(page.text.split("</script>")).toHaveLength(2);
  });

  it("serves the same page to every company: the resource holds no data", async () => {
    const other = await connect(newUser("Iqra"));
    const read = (t: string) => rpcOk<{ contents: { text: string }[] }>(t, "resources/read", { uri: WIDGETS.ordersTable.uri });
    expect((await read(other)).contents[0]!.text).toBe((await read(token)).contents[0]!.text);
  });

  it.each([
    [{ customer_email: "not-an-email" }],
    [{ items: [{ product: "Dish Soap 750ml", quantity: 0 }] }],
    [{ org_id: "someone-else" }],
  ])("open_order_form refuses %j before touching the database", async (args) => {
    await callRefused(token, "open_order_form", args);
  });
});
