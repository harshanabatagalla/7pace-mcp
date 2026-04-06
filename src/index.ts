import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";
import { SevenpaceClient } from "./7pace-client.js";
import {
  AdoClient,
  buildCompletedThroughWiql,
  buildTouchedInRangeWiql,
} from "./ado-client.js";
import {
  adoConfigHelpText,
  loadAdoConfig,
  loadConfig,
} from "./config.js";
import { localNoonTimestamp, toLocalWallIso } from "./datetime.js";
import {
  parseNaturalTimeLog,
  validateNaturalParse,
} from "./nl-parse.js";

function getClient(): SevenpaceClient | null {
  try {
    return new SevenpaceClient(loadConfig());
  } catch {
    return null;
  }
}

function configErrorText(): string {
  return (
    "7pace MCP is not configured. Set environment variables SEVENPACE_ORG (Azure DevOps organization name; used as 7pace subdomain) " +
    "and SEVENPACE_API_TOKEN (7pace Timetracker token from Timetracker → Settings → Reporting and API). " +
    "Optional: SEVENPACE_API_VERSION (default 3.2), SEVENPACE_BASE_URL (override REST base URL)."
  );
}

const server = new McpServer(
  {
    name: "sevenpace-timetracker-mcp",
    version: "1.0.0",
  },
  {
    instructions:
      "Log time to 7pace Timetracker for Azure DevOps (log_time, log_time_natural). " +
      "List work items you completed by date with list_completed_work_items; items you touched in a date range with list_work_items_touched_in_range (ADO PAT + project). " +
      "7pace requires SEVENPACE_ORG and SEVENPACE_API_TOKEN.",
  }
);

function throughIsoUtc(input: {
  throughDate?: string;
  year?: number;
  month?: number;
}): string {
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.throughDate?.trim() ?? "");
  if (ymd) {
    return `${ymd[1]}-${ymd[2]}-${ymd[3]}T23:59:59Z`;
  }
  const y = input.year ?? new Date().getFullYear();
  const m = input.month ?? 3;
  if (m < 1 || m > 12) {
    throw new Error("month must be 1–12");
  }
  const end = new Date(Date.UTC(y, m, 0, 23, 59, 59));
  return end.toISOString();
}

server.registerTool(
  "list_completed_work_items",
  {
    description:
      "List Azure DevOps work items assigned to you (@Me) in a terminal state with Closed Date on or before a cutoff. " +
      "Use for completed work items before a date. Requires AZURE_DEVOPS_PAT, AZURE_DEVOPS_PROJECT, and org (AZURE_DEVOPS_ORG or SEVENPACE_ORG). " +
      "Uses Microsoft.VSTS.Common.ClosedDate; adjust states if your process uses different names.",
    inputSchema: {
      throughDate: z
        .string()
        .optional()
        .describe(
          "Inclusive end calendar day YYYY-MM-DD. If omitted, uses year/month or defaults to month 3 of the current calendar year."
        ),
      year: z
        .number()
        .int()
        .optional()
        .describe("With month, last day of that month as cutoff (used if throughDate omitted)."),
      month: z
        .number()
        .int()
        .min(1)
        .max(12)
        .optional()
        .describe("1–12; default 3 when throughDate omitted."),
      project: z
        .string()
        .optional()
        .describe("Team project name; defaults to AZURE_DEVOPS_PROJECT env."),
      states: z
        .array(z.string())
        .optional()
        .describe(
          "Terminal states to include (default: Closed, Done, Resolved, Complete, Completed)."
        ),
      workItemTypes: z
        .array(z.string())
        .optional()
        .describe(
          "If set, only these types (e.g. Task, Bug, User Story). If omitted, all types match."
        ),
    },
  },
  async (args) => {
    const cfg = loadAdoConfig();
    if (!cfg) {
      return {
        content: [{ type: "text", text: adoConfigHelpText() }],
        isError: true,
      };
    }
    const project = args.project?.trim() || cfg.project;
    if (!project) {
      return {
        content: [{ type: "text", text: "Project missing: set tool argument or AZURE_DEVOPS_PROJECT." }],
        isError: true,
      };
    }
    const states =
      args.states?.length ? args.states : ["Closed", "Done", "Resolved", "Complete", "Completed"];
    let throughIso: string;
    try {
      throughIso = throughIsoUtc({
        throughDate: args.throughDate,
        year: args.year,
        month: args.month,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text", text: msg }], isError: true };
    }

    const wiql = buildCompletedThroughWiql({
      project,
      throughIsoUtc: throughIso,
      states,
      workItemTypes: args.workItemTypes,
    });

    try {
      const ado = new AdoClient({ ...cfg, project });
      const ids = await ado.runWiql(wiql);
      if (ids.length === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                `No work items matched.\n\n` +
                `WIQL used:\n${wiql}\n\n` +
                `If your process does not set Closed Date on Done, add states or use a different query in Azure DevOps.`,
            },
          ],
        };
      }
      const fields = [
        "System.Id",
        "System.Title",
        "System.WorkItemType",
        "System.State",
        "Microsoft.VSTS.Common.ClosedDate",
      ];
      const rows = await ado.getWorkItemFields(ids, fields);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ordered = ids.map((id) => byId.get(id)).filter(Boolean) as typeof rows;

      const lines = [
        `Found ${ordered.length} item(s) (assigned to you, closed on or before ${throughIso}).`,
        "",
        "| ID | Type | State | Closed (UTC) | Title |",
        "|---:|------|-------|--------------|-------|",
      ];
      for (const r of ordered) {
        const title = r.title.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
        lines.push(
          `| ${r.id} | ${r.type} | ${r.state} | ${r.closedDate ?? ""} | ${title} |`
        );
      }
      lines.push("", "Raw WIQL:", "```text", wiql, "```");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        content: [{ type: "text", text: msg }],
        isError: true,
      };
    }
  }
);

/** WIQL date-only bounds (Azure DevOps rejects time on ChangedDate for date-precision queries). */
function rangeWiqlDates(fromDate: string, toDate: string): { from: string; to: string } {
  const fromM = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromDate.trim());
  const toM = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toDate.trim());
  if (!fromM || !toM) {
    throw new Error("fromDate and toDate must be YYYY-MM-DD");
  }
  return {
    from: `${fromM[1]}-${fromM[2]}-${fromM[3]}`,
    to: `${toM[1]}-${toM[2]}-${toM[3]}`,
  };
}

server.registerTool(
  "list_work_items_touched_in_range",
  {
    description:
      "List Azure DevOps work items assigned to you (@Me) where System.ChangedDate falls between two calendar days (WIQL date-only, inclusive). " +
      "Use for 'what I worked on between date A and B'. Not the same as 7pace time logged. Requires AZURE_DEVOPS_PAT and AZURE_DEVOPS_PROJECT.",
    inputSchema: {
      fromDate: z.string().describe("Start calendar day YYYY-MM-DD (inclusive, WIQL date precision)."),
      toDate: z.string().describe("End calendar day YYYY-MM-DD (inclusive, WIQL date precision)."),
      project: z
        .string()
        .optional()
        .describe("Team project; defaults to AZURE_DEVOPS_PROJECT."),
      workItemTypes: z
        .array(z.string())
        .optional()
        .describe("Optional filter (e.g. Task, Bug)."),
    },
  },
  async (args) => {
    const cfg = loadAdoConfig();
    if (!cfg) {
      return {
        content: [{ type: "text", text: adoConfigHelpText() }],
        isError: true,
      };
    }
    const project = args.project?.trim() || cfg.project;
    if (!project) {
      return {
        content: [{ type: "text", text: "Project missing: set tool argument or AZURE_DEVOPS_PROJECT." }],
        isError: true,
      };
    }
    let range: { from: string; to: string };
    try {
      range = rangeWiqlDates(args.fromDate, args.toDate);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text", text: msg }], isError: true };
    }
    const wiql = buildTouchedInRangeWiql({
      project,
      fromIsoUtc: range.from,
      toIsoUtc: range.to,
      workItemTypes: args.workItemTypes,
    });
    try {
      const ado = new AdoClient({ ...cfg, project });
      const ids = await ado.runWiql(wiql);
      if (ids.length === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                `No work items matched.\n\n` +
                `WIQL used:\n${wiql}\n\n` +
                `Broader filters or different dates may help; ChangedDate is any field change while assigned to you.`,
            },
          ],
        };
      }
      const fields = [
        "System.Id",
        "System.Title",
        "System.WorkItemType",
        "System.State",
        "System.ChangedDate",
        "Microsoft.VSTS.Common.ClosedDate",
      ];
      const rows = await ado.getWorkItemFields(ids, fields);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ordered = ids.map((id) => byId.get(id)).filter(Boolean) as typeof rows;
      const lines = [
        `Found ${ordered.length} item(s) (assigned to you, ChangedDate from ${range.from} through ${range.to}, inclusive).`,
        "",
        "| ID | Type | State | Changed (UTC) | Closed (UTC) | Title |",
        "|---:|------|-------|-----------------|--------------|-------|",
      ];
      for (const r of ordered) {
        const title = r.title.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
        lines.push(
          `| ${r.id} | ${r.type} | ${r.state} | ${r.changedDate ?? ""} | ${r.closedDate ?? ""} | ${title} |`
        );
      }
      lines.push("", "Raw WIQL:", "```text", wiql, "```");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        content: [{ type: "text", text: msg }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "health",
  {
    description:
      "Verify 7pace API connectivity and return the current user from GET /api/rest/me.",
    inputSchema: {},
  },
  async () => {
    const client = getClient();
    if (!client) {
      return {
        content: [{ type: "text", text: configErrorText() }],
        isError: true,
      };
    }
    try {
      const me = await client.getMe();
      const lines = [
        "7pace API OK.",
        `User: ${me.user?.name ?? me.user?.uniqueName ?? "unknown"}`,
        `Account: ${me.account?.name ?? "unknown"}`,
      ];
      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        content: [{ type: "text", text: `health check failed: ${msg}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "list_activity_types",
  {
    description:
      "List 7pace activity types (names and ids). Use when log_time needs a specific activity type.",
    inputSchema: {},
  },
  async () => {
    const client = getClient();
    if (!client) {
      return {
        content: [{ type: "text", text: configErrorText() }],
        isError: true,
      };
    }
    try {
      const data = await client.getActivityTypes();
      const text = JSON.stringify(data, null, 2);
      return { content: [{ type: "text", text }] };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        content: [{ type: "text", text: msg }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "log_time",
  {
    description:
      "Create a 7pace worklog for an Azure DevOps work item. Duration is converted to seconds (7pace uses seconds per API samples).",
    inputSchema: {
      workItemId: z.number().int().positive().describe("Azure DevOps work item id"),
      date: z
        .string()
        .describe("Calendar date for the entry (YYYY-MM-DD), noon local wall time"),
      hours: z
        .number()
        .positive()
        .describe("Length in hours (e.g. 1.5 for 90 minutes)"),
      description: z.string().describe("Worklog comment / description"),
      activityType: z
        .string()
        .optional()
        .describe("Activity type name or GUID (optional)"),
    },
  },
  async ({ workItemId, date, hours, description, activityType }) => {
    const client = getClient();
    if (!client) {
      return {
        content: [{ type: "text", text: configErrorText() }],
        isError: true,
      };
    }
    try {
      const timestampIso = localNoonTimestamp(date);
      const lengthSeconds = hours * 3600;
      const created = await client.createWorkLog({
        timestampIso,
        lengthSeconds,
        workItemId,
        description,
        activityType,
      });
      const text = JSON.stringify(created, null, 2);
      return {
        content: [
          {
            type: "text",
            text: `Worklog created.\n${text}`,
          },
        ],
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        content: [{ type: "text", text: msg }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "log_time_natural",
  {
    description:
      "Parse a single natural-language line and create a worklog. Example: \"2h on #12345 yesterday — API review\". " +
      "Needs duration (e.g. 2h, 90m, 1:30), a date (e.g. yesterday or YYYY-MM-DD), and a work item (#id) and/or description text (7pace requires work item or comment). " +
      "Uses the host machine local timezone as reference for relative dates.",
    inputSchema: {
      text: z
        .string()
        .describe("Natural language time entry (work item, duration, date, description)"),
      activityType: z
        .string()
        .optional()
        .describe("Activity type name or GUID (optional)"),
    },
  },
  async ({ text, activityType }) => {
    const client = getClient();
    if (!client) {
      return {
        content: [{ type: "text", text: configErrorText() }],
        isError: true,
      };
    }

    const parsed = parseNaturalTimeLog(text);
    const missing = validateNaturalParse(parsed);
    if (missing.length) {
      return {
        content: [
          {
            type: "text",
            text:
              `Could not parse completely. Missing: ${missing.join(", ")}.\n` +
              `Detected: ${JSON.stringify(parsed.detected)}\n` +
              `Remainder (description candidate): "${parsed.description}"`,
          },
        ],
        isError: true,
      };
    }

    const { workItemId, hours, date, description } = parsed;
    if (hours === undefined || !date || Number.isNaN(date.getTime())) {
      return {
        content: [{ type: "text", text: "Internal parse error after validation." }],
        isError: true,
      };
    }

    const desc = description.trim() || "(no description)";

    try {
      const timestampIso = toLocalWallIso(date);
      const created = await client.createWorkLog({
        timestampIso,
        lengthSeconds: hours * 3600,
        workItemId,
        description: desc,
        activityType,
      });
      const wiPart =
        workItemId !== undefined ? `WI ${workItemId}` : "comment-only entry";
      const summary = [
        `Worklog created (${wiPart}), ${hours}h on ${timestampIso}.`,
        JSON.stringify(created, null, 2),
      ].join("\n");
      return { content: [{ type: "text", text: summary }] };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        content: [{ type: "text", text: msg }],
        isError: true,
      };
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
