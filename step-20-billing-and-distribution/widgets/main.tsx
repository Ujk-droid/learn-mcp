/**
 * The one script every Stockroom widget page runs.
 *
 * React and the ext-apps client are most of the bytes, so the three widgets
 * share ONE bundle instead of carrying three copies. Each ui:// resource is
 * the same script in a page that says which screen it is:
 *   <html data-widget="orders-table">   (see src/widgets/resources.ts)
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DashboardScreen } from "./dashboard";
import { MyPlanScreen } from "./my-plan";
import { OrderForm } from "./order-form";
import { OrdersTable } from "./orders-table";
import { SalesChart } from "./sales-chart";
import { TaskStatus } from "./task-status";

const SCREENS = { "orders-table": OrdersTable, "sales-chart": SalesChart, "order-form": OrderForm, "task-status": TaskStatus, dashboard: DashboardScreen, "my-plan": MyPlanScreen } as const;

const name = document.documentElement.dataset.widget as keyof typeof SCREENS | undefined;
const Screen = name ? SCREENS[name] : undefined;
const root = createRoot(document.getElementById("root")!);
root.render(<StrictMode>{Screen ? <Screen /> : <p className="status error">Unknown widget.</p>}</StrictMode>);
