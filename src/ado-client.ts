import type { AdoConfig } from "./config.js";

function basicAuth(pat: string): string {
  const token = Buffer.from(`:${pat}`, "utf8").toString("base64");
  return `Basic ${token}`;
}

function encodePathSegment(s: string): string {
  return encodeURIComponent(s).replace(/'/g, "%27");
}

export type WiqlWorkItemRef = { id: number };

export type AdoWorkItemRow = {
  id: number;
  title: string;
  type: string;
  state: string;
  closedDate: string | null;
  /** Present when System.ChangedDate was requested */
  changedDate?: string | null;
};

type WiqlResponse = {
  workItems?: WiqlWorkItemRef[];
};

type WorkItemsListResponse = {
  value?: Array<{
    id: number;
    fields?: Record<string, unknown>;
  }>;
};

function wiqlEscape(str: string): string {
  return str.replace(/'/g, "''");
}

export function buildCompletedThroughWiql(input: {
  project: string;
  throughIsoUtc: string;
  states: string[];
  workItemTypes?: string[];
}): string {
  const proj = wiqlEscape(input.project);
  const stateList = input.states
    .map((s) => `'${wiqlEscape(s)}'`)
    .join(", ");
  let typeClause = "";
  if (input.workItemTypes?.length) {
    const types = input.workItemTypes
      .map((t) => `'${wiqlEscape(t)}'`)
      .join(", ");
    typeClause = `  AND [System.WorkItemType] IN (${types})\n`;
  }
  return (
    `SELECT [System.Id], [System.Title], [System.WorkItemType], [System.State], [Microsoft.VSTS.Common.ClosedDate]\n` +
    `FROM workitems\n` +
    `WHERE [System.TeamProject] = '${proj}'\n` +
    `  AND [System.AssignedTo] = @Me\n` +
    `  AND [System.State] IN (${stateList})\n` +
    `  AND [Microsoft.VSTS.Common.ClosedDate] <= '${wiqlEscape(input.throughIsoUtc)}'\n` +
    typeClause +
    `ORDER BY [Microsoft.VSTS.Common.ClosedDate] DESC`
  );
}

/** Items assigned to @Me whose ChangedDate is in range (date-only strings; no time — ADO WIQL requirement). */
export function buildTouchedInRangeWiql(input: {
  project: string;
  fromIsoUtc: string;
  toIsoUtc: string;
  workItemTypes?: string[];
}): string {
  const proj = wiqlEscape(input.project);
  let typeClause = "";
  if (input.workItemTypes?.length) {
    const types = input.workItemTypes
      .map((t) => `'${wiqlEscape(t)}'`)
      .join(", ");
    typeClause = `  AND [System.WorkItemType] IN (${types})\n`;
  }
  return (
    `SELECT [System.Id], [System.Title], [System.WorkItemType], [System.State], [System.ChangedDate]\n` +
    `FROM workitems\n` +
    `WHERE [System.TeamProject] = '${proj}'\n` +
    `  AND [System.AssignedTo] = @Me\n` +
    `  AND [System.ChangedDate] >= '${wiqlEscape(input.fromIsoUtc)}'\n` +
    `  AND [System.ChangedDate] <= '${wiqlEscape(input.toIsoUtc)}'\n` +
    typeClause +
    `ORDER BY [System.ChangedDate] DESC`
  );
}

export class AdoClient {
  constructor(private readonly cfg: AdoConfig) {}

  private baseUrl(): string {
    return `https://dev.azure.com/${encodePathSegment(this.cfg.organization)}`;
  }

  private async adoFetch(path: string, init?: RequestInit): Promise<Response> {
    const url = `${this.baseUrl()}${path}`;
    const headers: Record<string, string> = {
      Authorization: basicAuth(this.cfg.pat),
      Accept: "application/json",
      ...(init?.headers as Record<string, string>),
    };
    return fetch(url, { ...init, headers });
  }

  async runWiql(wiql: string): Promise<number[]> {
    const path = `/${encodePathSegment(this.cfg.project)}/_apis/wit/wiql?api-version=${encodeURIComponent(this.cfg.apiVersion)}`;
    const res = await this.adoFetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: wiql }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Azure DevOps WIQL failed (${res.status}): ${text.slice(0, 800)}`);
    }
    const json = JSON.parse(text) as WiqlResponse;
    const ids = (json.workItems ?? []).map((w) => w.id);
    return ids;
  }

  async getWorkItemFields(
    ids: number[],
    fieldNames: string[]
  ): Promise<AdoWorkItemRow[]> {
    if (ids.length === 0) return [];
    const chunkSize = 200;
    const fieldsParam = fieldNames.join(",");
    const rows: AdoWorkItemRow[] = [];

    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const idsParam = chunk.join(",");
      const path = `/_apis/wit/workitems?ids=${encodeURIComponent(idsParam)}&fields=${encodeURIComponent(fieldsParam)}&api-version=${encodeURIComponent(this.cfg.apiVersion)}`;
      const res = await this.adoFetch(path);
      const text = await res.text();
      if (!res.ok) {
        throw new Error(
          `Azure DevOps work items failed (${res.status}): ${text.slice(0, 800)}`
        );
      }
      const json = JSON.parse(text) as WorkItemsListResponse;
      for (const item of json.value ?? []) {
        const f = item.fields ?? {};
        const wantChanged = fieldNames.includes("System.ChangedDate");
        rows.push({
          id: item.id,
          title: String(f["System.Title"] ?? ""),
          type: String(f["System.WorkItemType"] ?? ""),
          state: String(f["System.State"] ?? ""),
          closedDate:
            f["Microsoft.VSTS.Common.ClosedDate"] != null
              ? String(f["Microsoft.VSTS.Common.ClosedDate"])
              : null,
          ...(wantChanged
            ? {
                changedDate:
                  f["System.ChangedDate"] != null
                    ? String(f["System.ChangedDate"])
                    : null,
              }
            : {}),
        });
      }
    }

    return rows;
  }
}
