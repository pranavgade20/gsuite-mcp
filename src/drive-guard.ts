import type { OAuth2Client } from "google-auth-library";

// Last line of defence for Drive: every Google API request from this server goes through the
// account's OAuth2Client, so refusing deletion here holds whatever a tool asks for. With the
// full `drive` scope Google itself would allow deleting, trashing and re-sharing files.
export class DriveDeletionBlocked extends Error {
  constructor(reason: string) {
    super(`Blocked by gsuite-mcp: ${reason}. This server never deletes, trashes or re-shares Drive files.`);
    this.name = "DriveDeletionBlocked";
  }
}

type RequestLike = { url?: string | URL; method?: string; data?: unknown };

function parseBody(data: unknown): unknown {
  if (typeof data !== "string") return data;
  try { return JSON.parse(data); } catch { return undefined; }
}

// Moving to the trash is allowed only through drive_trash_file (DRIVE_ENABLE_TRASH), which marks its own
// request; permanent deletion, emptying the trash and sharing changes are always refused.
export const TRASH_HEADER = "x-gsuite-mcp-trash";

export function assertDriveRequestAllowed(options: RequestLike & { headers?: unknown }, allowTrash = false): void {
  if (!options.url) return;
  let url: URL;
  try { url = new URL(String(options.url)); } catch { return; }
  if (!url.hostname.endsWith("googleapis.com")) return;
  if (!/^\/(?:upload\/)?drive\//.test(url.pathname)) return;

  const method = (options.method ?? "GET").toUpperCase();
  if (method === "DELETE") throw new DriveDeletionBlocked("DELETE request to the Drive API");
  if (/\/trash(?:\/|$)|\/emptyTrash(?:\/|$)/.test(url.pathname)) {
    throw new DriveDeletionBlocked("Drive trash endpoint");
  }
  if (/\/permissions(?:\/|$)/.test(url.pathname) && method !== "GET") {
    throw new DriveDeletionBlocked("Drive sharing change");
  }
  const body = parseBody(options.data);
  if (body && typeof body === "object" && (body as { trashed?: unknown }).trashed === true) {
    const marked = allowTrash && method === "PATCH" && hasHeader(options.headers, TRASH_HEADER)
      && Object.keys(body).length === 1 && /^\/drive\/v3\/files\/[A-Za-z0-9_-]+$/.test(url.pathname);
    if (!marked) throw new DriveDeletionBlocked("request that would move a file to the trash");
  }
}

function hasHeader(headers: unknown, name: string): boolean {
  if (!headers || typeof headers !== "object") return false;
  if (typeof (headers as { has?: unknown }).has === "function") return (headers as Headers).has(name);
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function stripHeader(headers: unknown, name: string): void {
  if (!headers || typeof headers !== "object") return;
  if (typeof (headers as { delete?: unknown }).delete === "function") { (headers as Headers).delete(name); return; }
  for (const key of Object.keys(headers)) if (key.toLowerCase() === name) delete (headers as Record<string, unknown>)[key];
}

export function guardDriveRequests<T extends OAuth2Client>(client: T, allowTrash = false): T {
  const original = client.request.bind(client) as (options: RequestLike, callback?: (error: Error) => void) => unknown;
  (client as unknown as { request: unknown }).request = (options: RequestLike, callback?: (error: Error) => void) => {
    try {
      assertDriveRequestAllowed(options, allowTrash);
      stripHeader((options as { headers?: unknown }).headers, TRASH_HEADER);
    } catch (error) {
      if (callback) { callback(error as Error); return; }
      return Promise.reject(error);
    }
    return original(options, callback);
  };
  return client;
}
