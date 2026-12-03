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

export function assertDriveRequestAllowed(options: RequestLike): void {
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
    throw new DriveDeletionBlocked("request that would move a file to the trash");
  }
}

export function guardDriveRequests<T extends OAuth2Client>(client: T): T {
  const original = client.request.bind(client) as (options: RequestLike, callback?: (error: Error) => void) => unknown;
  (client as unknown as { request: unknown }).request = (options: RequestLike, callback?: (error: Error) => void) => {
    try {
      assertDriveRequestAllowed(options);
    } catch (error) {
      if (callback) { callback(error as Error); return; }
      return Promise.reject(error);
    }
    return original(options, callback);
  };
  return client;
}
