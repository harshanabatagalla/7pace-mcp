export type SevenpaceConfig = {
  organization: string;
  apiToken: string;
  apiVersion: string;
  /** Full REST base: `https://{SEVENPACE_ORG}.timehub.7pace.com/api/rest` unless overridden */
  restBaseUrl: string;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(s: string): boolean {
  return UUID_RE.test(s.trim());
}

export function loadConfig(): SevenpaceConfig {
  const org = process.env.SEVENPACE_ORG?.trim();
  const token = process.env.SEVENPACE_API_TOKEN?.trim();
  const apiVersion = (process.env.SEVENPACE_API_VERSION ?? "3.2").trim();
  const override = process.env.SEVENPACE_BASE_URL?.trim();

  if (!org || !token) {
    throw new Error(
      "Missing SEVENPACE_ORG or SEVENPACE_API_TOKEN. Set both environment variables (see README)."
    );
  }

  let restBaseUrl: string;
  if (override) {
    const u = override.replace(/\/$/, "");
    restBaseUrl = u.endsWith("/api/rest") ? u : `${u}/api/rest`;
  } else {
    restBaseUrl = `https://${org}.timehub.7pace.com/api/rest`;
  }

  return {
    organization: org,
    apiToken: token,
    apiVersion,
    restBaseUrl,
  };
}

/** Azure DevOps REST (WIQL / work items). PAT is separate from the 7pace token. */
export type AdoConfig = {
  organization: string;
  project: string;
  pat: string;
  apiVersion: string;
};

/**
 * Returns null if Azure DevOps listing is not configured (missing PAT or project).
 * Org falls back to SEVENPACE_ORG when AZURE_DEVOPS_ORG is unset.
 */
export function loadAdoConfig(): AdoConfig | null {
  const pat = process.env.AZURE_DEVOPS_PAT?.trim();
  const project = process.env.AZURE_DEVOPS_PROJECT?.trim();
  const org =
    process.env.AZURE_DEVOPS_ORG?.trim() ||
    process.env.SEVENPACE_ORG?.trim();
  const apiVersion = (process.env.AZURE_DEVOPS_API_VERSION ?? "7.1").trim();

  if (!pat || !project || !org) {
    return null;
  }

  return { organization: org, project, pat, apiVersion };
}

export function adoConfigHelpText(): string {
  return (
    "Azure DevOps work-item queries are not configured. Set AZURE_DEVOPS_PAT (PAT with Work Items Read), " +
    "AZURE_DEVOPS_PROJECT (Azure DevOps team project name), and AZURE_DEVOPS_ORG (optional; falls back to SEVENPACE_ORG). " +
    "See README."
  );
}
