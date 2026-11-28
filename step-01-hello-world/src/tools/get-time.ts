import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const inputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "IANA time zone name, e.g. \"Asia/Karachi\", \"Europe/London\" or \"America/New_York\". Defaults to \"UTC\".",
    ),
});

const outputSchema = z.object({
  timezone: z.string().describe("The IANA time zone used."),
  localTime: z.string().describe("Local date and time, formatted YYYY-MM-DD HH:mm:ss."),
  utcOffset: z.string().describe("Offset from UTC, e.g. GMT+05:00."),
  isoUtc: z.string().describe("The same instant in ISO 8601, in UTC."),
});

/**
 * Formats `date` in `timeZone`, or returns undefined if the zone is not a
 * valid IANA name. Intl throws a RangeError for unknown zones, and that is how
 * we validate it, because Zod can't know the IANA list.
 */
function formatInZone(date: Date, timeZone: string) {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
  } catch {
    return undefined;
  }
  const parts = format.formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";

  return {
    localTime: `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`,
    utcOffset: get("timeZoneName"),
  };
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time in a given IANA time zone (UTC if none is given). " +
        "Use this whenever the user asks what time or date it is, here or somewhere else. " +
        "Convert city names to IANA zones first, e.g. Karachi -> Asia/Karachi.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      const formatted = formatInZone(now, zone);
      if (!formatted) {
        // A recoverable error: tell the model what went wrong and how to fix it.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `"${zone}" is not a valid IANA time zone. ` +
                `Use a name like "Asia/Karachi" or "Europe/London", or omit timezone for UTC.`,
            },
          ],
        };
      }

      const output = { timezone: zone, ...formatted, isoUtc: now.toISOString() };
      return {
        content: [
          {
            type: "text",
            text: `It is ${output.localTime} in ${zone} (${output.utcOffset}).`,
          },
        ],
        structuredContent: output,
      };
    },
  );
}
