import assert from "node:assert/strict";
import test from "node:test";
import { OAuth2Client } from "google-auth-library";
import { google } from "googleapis";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { scopesFor } from "../src/config.js";
import { assertDriveRequestAllowed, guardDriveRequests, TRASH_HEADER } from "../src/drive-guard.js";
import { copyFile, googleTypeFor, MAX_BATCH, MAX_UPLOAD_BYTES, registerDriveWriteTools, runBatch, uploadToFolder } from "../src/tools/drive-write.js";

test("write mode adds drive.file next to drive.readonly and never asks for full drive", () => {
  assert.deepEqual(scopesFor().filter((scope) => scope.includes("/drive")), ["https://www.googleapis.com/auth/drive.readonly"]);
  assert.deepEqual(scopesFor({ enableDriveWrite: true }).filter((scope) => scope.includes("/drive")), [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/drive.file",
  ]);
});

test("guard refuses deletion, trash and sharing changes but allows normal Drive calls", () => {
  const base = "https://www.googleapis.com/drive/v3";
  for (const blocked of [
    { url: `${base}/files/abc`, method: "DELETE" },
    { url: `${base}/files/trash`, method: "DELETE" },
    { url: `${base}/drives/abc`, method: "DELETE" },
    { url: "https://www.googleapis.com/drive/v2/files/abc/trash", method: "POST" },
    { url: `${base}/files/abc`, method: "PATCH", data: { trashed: true } },
    { url: `${base}/files/abc`, method: "PATCH", data: JSON.stringify({ name: "x", trashed: true }) },
    { url: `${base}/files/abc/permissions`, method: "POST", data: { role: "reader" } },
    { url: `${base}/files/abc/permissions/xyz`, method: "PATCH" },
  ]) assert.throws(() => assertDriveRequestAllowed(blocked), /Blocked by gsuite-mcp/, JSON.stringify(blocked));
  for (const allowed of [
    { url: `${base}/files/abc`, method: "GET" },
    { url: `${base}/files`, method: "POST", data: { name: "x", parents: ["p"] } },
    { url: "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", method: "POST" },
    { url: `${base}/files/abc`, method: "PATCH", data: { name: "new" } },
    { url: `${base}/files/abc/permissions`, method: "GET" },
    { url: "https://gmail.googleapis.com/gmail/v1/users/me/drafts/abc", method: "DELETE" },
  ]) assert.doesNotThrow(() => assertDriveRequestAllowed(allowed), JSON.stringify(allowed));
});

function recordingClient(allowTrash = false) {
  const calls: { url: string; method: string; data: unknown; params: unknown; headers?: unknown }[] = [];
  const client = guardDriveRequests(new OAuth2Client(), allowTrash);
  // Below the guard: record what would be sent instead of calling Google.
  (client as unknown as { requestAsync: unknown }).requestAsync = async (options: { url: string; method?: string; data?: unknown; params?: unknown }) => {
    calls.push({ url: String(options.url), method: options.method ?? "GET", data: options.data, params: options.params, headers: (options as { headers?: unknown }).headers });
    const url = String(options.url);
    const data = url.includes("/files/folder1") || url.includes("/files/folder2")
      ? { id: "folder", mimeType: "application/vnd.google-apps.folder", driveId: "d1", capabilities: { canAddChildren: true } }
      : url.includes("/files/file1") ? { id: "file1", parents: ["old"], driveId: "d1" }
      : url.includes("/files/deck1") ? { id: "deck1", name: "deck.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" }
      : { id: "new" };
    return { data, status: 200, headers: {}, config: options, statusText: "OK", request: { responseURL: url } };
  };
  client.setCredentials({ access_token: "test" });
  return { client, calls };
}

test("a guarded googleapis client never sends a Drive delete or trash", async () => {
  const { client, calls } = recordingClient();
  const drive = google.drive({ version: "v3", auth: client });
  await assert.rejects(drive.files.delete({ fileId: "abc", supportsAllDrives: true }), /Blocked by gsuite-mcp/);
  await assert.rejects(drive.files.emptyTrash({}), /Blocked by gsuite-mcp/);
  await assert.rejects(drive.files.update({ fileId: "abc", requestBody: { trashed: true } }), /Blocked by gsuite-mcp/);
  await assert.rejects(drive.permissions.create({ fileId: "abc", requestBody: { role: "reader", type: "anyone" } }), /Blocked by gsuite-mcp/);
  await assert.rejects(drive.drives.delete({ driveId: "abc" }), /Blocked by gsuite-mcp/);
  assert.equal(calls.length, 0);
});

test("write tools are add/rename/move only unless trash is enabled", async () => {
  const withTrash = new McpServer({ name: "t", version: "1" });
  registerDriveWriteTools(withTrash, true);
  const trashClient = new Client({ name: "c", version: "1" });
  const [ta, tb] = InMemoryTransport.createLinkedPair();
  await withTrash.connect(tb);
  await trashClient.connect(ta);
  try {
    const names = (await trashClient.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes("drive_trash_file") && names.includes("drive_trash_files"));
    assert.ok(!names.some((name) => /delete|share|permission/.test(name)));
  } finally { await trashClient.close(); }

  const server = new McpServer({ name: "t", version: "1" });
  registerDriveWriteTools(server);
  const client = new Client({ name: "c", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "drive_batch", "drive_copy_file", "drive_create_folder", "drive_move_file", "drive_rename_file", "drive_save_gmail_attachment", "drive_upload_file",
    ]);
    for (const name of names) assert.doesNotMatch(name, /delete|trash|share|permission/);
  } finally { await client.close(); }
});

test("allowed calls still pass through the guard: upload creates a new file in the folder", async () => {
  const { client, calls } = recordingClient();
  const drive = google.drive({ version: "v3", auth: client });
  const file = await uploadToFolder(drive, "folder1", " waiver.pdf ", "application/pdf", Buffer.from("%PDF-1.4"));
  assert.equal(file.id, "new");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "GET");
  assert.match(calls[1].url, /\/upload\/drive\/v3\/files/);
  assert.equal(calls[1].method, "POST");
  await assert.rejects(uploadToFolder(drive, "folder1", "big", "application/pdf", Buffer.alloc(MAX_UPLOAD_BYTES + 1)), /limit/);
  assert.equal(calls.length, 2);
});

test("trash is only possible through the marked request, and only when enabled", async () => {
  const base = "https://www.googleapis.com/drive/v3/files/abc";
  const marked = { url: base, method: "PATCH", data: { trashed: true }, headers: { [TRASH_HEADER]: "1" } };
  assert.doesNotThrow(() => assertDriveRequestAllowed(marked, true));
  assert.throws(() => assertDriveRequestAllowed(marked, false), /Blocked/);
  assert.throws(() => assertDriveRequestAllowed({ ...marked, headers: {} }, true), /Blocked/);
  assert.throws(() => assertDriveRequestAllowed({ ...marked, data: { trashed: true, name: "x" } }, true), /Blocked/);
  assert.throws(() => assertDriveRequestAllowed({ ...marked, method: "DELETE" }, true), /Blocked/);
  assert.throws(() => assertDriveRequestAllowed({ ...marked, url: "https://www.googleapis.com/drive/v3/files/trash", method: "DELETE" }, true), /Blocked/);

  const { client, calls } = recordingClient(true);
  const drive = google.drive({ version: "v3", auth: client });
  await assert.rejects(drive.files.update({ fileId: "abc", requestBody: { trashed: true } }), /Blocked/);
  await assert.rejects(drive.files.delete({ fileId: "abc" }), /Blocked/);
  assert.equal(calls.length, 0);
  await drive.files.update({ fileId: "abc", supportsAllDrives: true, requestBody: { trashed: true } }, { headers: { [TRASH_HEADER]: "1" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PATCH");
  assert.ok(!JSON.stringify(calls[0].headers ?? {}).toLowerCase().includes(TRASH_HEADER), "marker header is not sent to Google");
});

test("batches run every item in order, report failures, and can stop early", async () => {
  const seen: number[] = [];
  const work = async (n: number) => { seen.push(n); if (n === 2) throw new Error("boom"); return n * 10; };
  const all = await runBatch([1, 2, 3], work);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual([all.total, all.succeeded, all.failed, all.skipped], [3, 2, 1, 0]);
  assert.deepEqual(all.results[1], { index: 1, ok: false, error: "boom" });
  seen.length = 0;
  const stopped = await runBatch([1, 2, 3], work, true);
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual([stopped.succeeded, stopped.failed, stopped.skipped], [1, 1, 1]);
});

test("drive_batch rejects unknown actions, extra fields and oversized lists before doing anything", async () => {
  const server = new McpServer({ name: "t", version: "1" });
  registerDriveWriteTools(server);
  const client = new Client({ name: "c", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    for (const operations of [
      [{ action: "delete", file_id_or_url: "abc" }],
      [{ action: "trash", file_id_or_url: "abc" }],
      [{ action: "rename", file_id_or_url: "abc", name: "x", trashed: true }],
      [],
      Array.from({ length: MAX_BATCH + 1 }, () => ({ action: "rename", file_id_or_url: "abc", name: "x" })),
    ]) {
      const result = await client.callTool({ name: "drive_batch", arguments: { operations } });
      assert.equal(result.isError, true, JSON.stringify(operations).slice(0, 80));
    }
  } finally { await client.close(); }
});

test("upload's content is declared as base64 so a bridge can fill it from a binary file", async () => {
  const server = new McpServer({ name: "t", version: "1" });
  registerDriveWriteTools(server);
  const client = new Client({ name: "c", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const upload = (await client.listTools()).tools.find((tool) => tool.name === "drive_upload_file")!;
    const property = (upload.inputSchema.properties as Record<string, { contentEncoding?: string }>).content_base64;
    assert.equal(property.contentEncoding, "base64");
    const bad = await client.callTool({ name: "drive_upload_file", arguments: { name: "x", parent_id_or_url: "p", mime_type: "application/pdf", content_base64: "not base64!" } });
    assert.equal(bad.isError, true);
  } finally { await client.close(); }
});

test("copy reads the source, checks the folder, then POSTs files/<id>/copy with the new name and parent", async () => {
  const { client, calls } = recordingClient();
  const drive = google.drive({ version: "v3", auth: client });
  const result = await copyFile({ drive }, "https://docs.google.com/document/d/file1/edit", "folder2", " AISB Ops Playbook - SF Mar 2027 ");
  assert.equal(result.file.id, "file1"); // the stub answers by URL; the copy call is /files/file1/copy
  assert.deepEqual(calls.map((c) => c.method), ["GET", "GET", "POST"]);
  assert.match(calls[2].url, /\/drive\/v3\/files\/file1\/copy/);
  assert.deepEqual(calls[2].data, { name: "AISB Ops Playbook - SF Mar 2027", parents: ["folder2"] });
  assert.equal((calls[2].params as { supportsAllDrives?: boolean }).supportsAllDrives, true);
  await assert.rejects(copyFile({ drive }, "folder1", "folder2"), /Folders can't be copied/);
});

test("convert_to_google: copy asks Drive for the Google type, upload refuses types Drive can't convert", async () => {
  const { client, calls } = recordingClient();
  const drive = google.drive({ version: "v3", auth: client });
  await copyFile({ drive }, "deck1", "folder2", "Names & Faces", true);
  const post = calls.find((c) => c.method === "POST")!;
  assert.match(post.url, /\/files\/deck1\/copy/);
  assert.deepEqual(post.data, { name: "Names & Faces", parents: ["folder2"], mimeType: "application/vnd.google-apps.presentation" });
  assert.equal(googleTypeFor("application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "application/vnd.google-apps.document");
  assert.equal(googleTypeFor("text/csv"), "application/vnd.google-apps.spreadsheet");
  await assert.rejects(uploadToFolder(drive, "folder1", "x", "application/pdf", Buffer.from("%PDF"), true), /Can't convert application\/pdf/);
  const n = calls.length;
  await uploadToFolder(drive, "folder1", "deck", "application/vnd.openxmlformats-officedocument.presentationml.presentation", Buffer.from("PK"), true);
  assert.match(calls[n + 1].url, /\/upload\/drive\/v3\/files/);
  // multipart body: metadata part asks for the Google type, media part keeps the Office type
  const parts = (calls[n + 1].data as { _readableState: { buffer: Buffer[] } })._readableState.buffer;
  const body = Buffer.concat(parts.map((b) => Buffer.from(b))).toString();
  assert.match(body, /"mimeType":"application\/vnd\.google-apps\.presentation"/);
  assert.match(body, /content-type: application\/vnd\.openxmlformats-officedocument\.presentationml\.presentation/);
});
