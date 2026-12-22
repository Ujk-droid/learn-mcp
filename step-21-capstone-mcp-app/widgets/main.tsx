/**
 * One script shared by every Stockroom widget page.
 * Each ui:// resource is this script in a page that declares which screen via data-widget.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DashboardScreen } from "./dashboard";
import { MyPlanScreen } from "./my-plan";
import { StockTable } from "./stock-table";
import { ReorderForm } from "./reorder-form";
import { PoCard } from "./po-card";

const SCREENS = {
  "stock-table": StockTable,
  "reorder-form": ReorderForm,
  "po-card": PoCard,
  dashboard: DashboardScreen,
  "my-plan": MyPlanScreen,
} as const;

const name = document.documentElement.dataset.widget as keyof typeof SCREENS | undefined;
const Screen = name ? SCREENS[name] : undefined;
const root = createRoot(document.getElementById("root")!);
root.render(<StrictMode>{Screen ? <Screen /> : <p className="status error">Unknown widget.</p>}</StrictMode>);
