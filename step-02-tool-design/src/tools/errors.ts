/**
 * A tool error the model can act on: `isError: true` keeps it inside the
 * conversation (instead of a protocol failure), and the text says what to do next.
 */
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}
