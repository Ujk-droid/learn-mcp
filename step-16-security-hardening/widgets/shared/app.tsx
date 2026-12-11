/**
 * What every Stockroom widget shares: connecting to the host, following its
 * theme, receiving the tool's arguments and result, and calling tools back.
 *
 * Only the standard MCP Apps APIs (@modelcontextprotocol/ext-apps), nothing
 * Claude-only or ChatGPT-only, so the same widget works in both.
 */
import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { type ReactNode, useState } from "react";

type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;

/** A tool's answer as the widget uses it: the structured data, or the tool's own error message. */
export type Outcome<T> = { ok: true; data: T } | { ok: false; message: string };

/** The tool's text, for errors: our tools put a clear, recoverable message there. */
const textOf = (result: ToolResult): string =>
  result.content
    ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n") || "The tool returned no message.";

export function outcomeOf<T>(result: ToolResult): Outcome<T> {
  if (result.isError || result.structuredContent === undefined) return { ok: false, message: textOf(result) };
  return { ok: true, data: result.structuredContent as T };
}

/**
 * Connects to the host and keeps the tool's ARGUMENTS (what the model asked
 * for) and RESULT (what the tool returned). The handlers are set before
 * connecting, so the first result isn't missed.
 */
export function useToolWidget<Input, Output>(name: string) {
  const [input, setInput] = useState<Input | undefined>();
  const [outcome, setOutcome] = useState<Outcome<Output> | undefined>();
  const [cancelled, setCancelled] = useState(false);

  const { app, isConnected, error } = useApp({
    appInfo: { name: `stockroom-${name}`, version: "0.11.0" },
    capabilities: {},
    // The iframe grows and shrinks with the content, so nothing is cut off.
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolinput = ({ arguments: args }) => setInput((args ?? {}) as Input);
      created.ontoolresult = (result) => setOutcome(outcomeOf<Output>(result));
      created.ontoolcancelled = () => setCancelled(true);
    },
  });
  // The host's theme (light or dark), colours, fonts and radii, as CSS variables.
  useHostStyles(app, app?.getHostContext());

  return { app, isConnected, error, input, outcome, cancelled };
}

/**
 * Calls a tool on OUR server through the host (book lesson 20.3). The host
 * sends it to /mcp with the user's own token, so the server checks the
 * caller and their company exactly as for a call the model makes.
 */
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>): Promise<Outcome<T>> {
  try {
    return outcomeOf<T>(await app.callServerTool({ name, arguments: args }));
  } catch (error) {
    return { ok: false, message: `The app couldn't reach the server (${(error as Error).message}). Try again.` };
  }
}

/** The states every widget shows the same way before it has data. */
export function Frame(props: {
  title: string;
  isConnected: boolean;
  error: Error | null;
  cancelled: boolean;
  outcome: Outcome<unknown> | undefined;
  children?: ReactNode;
}) {
  const { title, isConnected, error, cancelled, outcome } = props;
  let body: ReactNode = props.children;
  if (error) body = <p className="status error">Couldn't connect to the chat app: {error.message}</p>;
  else if (cancelled) body = <p className="status">The request was cancelled.</p>;
  else if (!isConnected || !outcome) body = <p className="status" aria-live="polite">Loading…</p>;
  else if (!outcome.ok) body = <p className="status error" role="alert">{outcome.message}</p>;
  return (
    <main className="widget" aria-label={title}>
      {body}
    </main>
  );
}

/** Money as plain numbers with 2 decimals, in the host's locale. The currency is a company setting, so no symbol. */
export const money = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
