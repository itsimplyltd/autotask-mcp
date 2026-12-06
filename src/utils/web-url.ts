// Autotask web-UI base URL helpers. The MCP Apps cards link to the Autotask
// web UI (not the REST API), whose host is ww<N>.autotask.net for the zone
// whose API host is webservices<N>.autotask.net. Nothing here hard-codes a zone.

const API_HOST = /^webservices(\d+)\.autotask\.net$/i;
const WEB_HOST = /^[a-z0-9-]+\.autotask\.net$/;
const MAX_LENGTH = 200;

/** Derive the web UI base from a REST API base URL, or undefined if it isn't a recognised zone host. */
export function autotaskWebBaseFromApiUrl(apiUrl: string): string | undefined {
  if (typeof apiUrl !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return undefined;
  }
  const m = API_HOST.exec(url.hostname);
  return m ? `https://ww${m[1]}.autotask.net` : undefined;
}

/** Accept only a plain https Autotask host; returns the origin (no path) or undefined. */
export function safeAutotaskWebBase(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_LENGTH) return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
  const host = url.hostname.toLowerCase();
  if (!WEB_HOST.test(host)) return undefined;
  return `https://${host}`;
}

/** AUTOTASK_WEB_URL (validated) wins; otherwise derive from the API URL. */
export function resolveAutotaskWebBase(
  env: Record<string, string | undefined>,
  apiUrl: string | undefined,
): string | undefined {
  const fromEnv = safeAutotaskWebBase(env.AUTOTASK_WEB_URL);
  if (fromEnv) return fromEnv;
  return apiUrl ? autotaskWebBaseFromApiUrl(apiUrl) : undefined;
}

/** The ticket detail URL, or null unless webBase is present and id is a positive integer. */
export function ticketUrl(webBase: string | undefined, id: unknown): string | null {
  if (!webBase || typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
  return `${webBase.replace(/\/+$/, '')}/Mvc/ServiceDesk/TicketDetail.mvc?workspace=False&ticketId=${id}`;
}
