import type { SevenpaceConfig } from "./config.js";
import { isUuid } from "./config.js";

export type SevenpaceEnvelope<T> = { data: T } | { error: SevenpaceErrorBody };

export type SevenpaceErrorBody = {
  code?: string;
  message?: string;
  [key: string]: unknown;
};

export type MeResponse = {
  user?: { name?: string; id?: string; uniqueName?: string };
  account?: { name?: string; id?: string };
  timeZone?: number;
};

export type ActivityTypesResponse = {
  enabled?: boolean;
  activityTypes?: Array<{ id: string; name: string; color?: string }>;
  systemDefaultActivityTypeId?: string;
};

export type WorkLogRecord = {
  id?: string;
  timestamp?: string;
  length?: number;
  workItemId?: number | null;
  comment?: string | null;
  activityType?: { id?: string; name?: string };
};

export class SevenpaceClient {
  constructor(private readonly cfg: SevenpaceConfig) {}

  private url(path: string, query?: Record<string, string | undefined>): string {
    const q = new URLSearchParams({ "api-version": this.cfg.apiVersion });
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) q.set(k, v);
      }
    }
    return `${this.cfg.restBaseUrl}${path}?${q.toString()}`;
  }

  private async request<T>(
    method: string,
    path: string,
    opts?: { query?: Record<string, string | undefined>; body?: unknown }
  ): Promise<T> {
    const url = this.url(path, opts?.query);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.cfg.apiToken}`,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (opts?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }

    const res = await fetch(url, init);
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      throw new Error(
        `7pace API non-JSON response (${res.status}): ${text.slice(0, 500)}`
      );
    }

    if (!res.ok) {
      const err = json as SevenpaceEnvelope<unknown>;
      const body =
        err && typeof err === "object" && "error" in err
          ? (err as { error: SevenpaceErrorBody }).error
          : undefined;
      const msg =
        body?.message ??
        body?.code ??
        (typeof json === "object" && json !== null
          ? JSON.stringify(json)
          : text);
      throw new Error(`7pace HTTP ${res.status}: ${msg}`);
    }

    if (
      json &&
      typeof json === "object" &&
      "error" in json &&
      (json as { error: unknown }).error
    ) {
      const e = (json as { error: SevenpaceErrorBody }).error;
      throw new Error(
        `7pace error${e.code ? ` [${e.code}]` : ""}: ${e.message ?? JSON.stringify(e)}`
      );
    }

    return json as T;
  }

  async getMe(): Promise<MeResponse> {
    const env = await this.request<SevenpaceEnvelope<MeResponse>>("GET", "/me");
    if (!("data" in env) || !env.data) {
      throw new Error("Unexpected /me response shape");
    }
    return env.data;
  }

  async getActivityTypes(): Promise<ActivityTypesResponse> {
    const env = await this.request<SevenpaceEnvelope<ActivityTypesResponse>>(
      "GET",
      "/activityTypes"
    );
    if (!("data" in env) || !env.data) {
      throw new Error("Unexpected /activityTypes response shape");
    }
    return env.data;
  }

  async resolveActivityType(
    activityType?: string
  ): Promise<{ id: string } | undefined> {
    if (!activityType?.trim()) return undefined;
    const raw = activityType.trim();
    if (isUuid(raw)) {
      return { id: raw };
    }
    const { activityTypes } = await this.getActivityTypes();
    const lower = raw.toLowerCase();
    const found = activityTypes?.find((a) => a.name.toLowerCase() === lower);
    if (!found) {
      throw new Error(
        `Activity type "${raw}" not found. Use list_activity_types to see valid names or pass a GUID.`
      );
    }
    return { id: found.id };
  }

  /**
   * lengthSeconds: 7pace uses seconds (e.g. 3600 = 1 hour) per official samples.
   */
  async createWorkLog(input: {
    timestampIso: string;
    lengthSeconds: number;
    workItemId?: number;
    description: string;
    activityType?: string;
  }): Promise<WorkLogRecord> {
    const activity = await this.resolveActivityType(input.activityType);

    const body: Record<string, unknown> = {
      timestamp: input.timestampIso,
      length: Math.round(input.lengthSeconds),
      comment: input.description,
    };
    if (input.workItemId !== undefined && input.workItemId !== null) {
      body.workItemId = input.workItemId;
    }
    if (activity) {
      // API expects a string GUID field, not a nested object (see 7pace validation errors on `{ id: ... }`).
      body.activityTypeId = activity.id;
    }

    const env = await this.request<SevenpaceEnvelope<WorkLogRecord>>(
      "POST",
      "/workLogs",
      { body }
    );
    if (!("data" in env)) {
      throw new Error("Unexpected workLogs POST response");
    }
    return env.data as WorkLogRecord;
  }
}
