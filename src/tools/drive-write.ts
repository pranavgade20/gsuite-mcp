import { Readable } from "node:stream";
import { google, drive_v3, gmail_v1 } from "googleapis";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { accountEmailSchema, accountFor } from "./common.js";
import { parseDriveFileId } from "./drive.js";
import { TRASH_HEADER } from "../drive-guard.js";

// Drive write tools: create folders, upload files, save Gmail attachments, copy, rename and move.
// Under the drive.file scope, rename and move only work on items this app created.
// Deliberately no delete, trash, content overwrite or sharing tools; drive-guard.ts also refuses
// those requests at the HTTP layer.

const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";

// Office (and a few other) types Drive can convert to an editable Google file on upload or copy.
export const CONVERT_TO_GOOGLE: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "application/vnd.google-apps.document",
  "application/msword": "application/vnd.google-apps.document",
  "application/rtf": "application/vnd.google-apps.document",
  "text/plain": "application/vnd.google-apps.document",
  "text/html": "application/vnd.google-apps.document",
  "application/vnd.oasis.opendocument.text": "application/vnd.google-apps.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "application/vnd.google-apps.spreadsheet",
  "application/vnd.ms-excel": "application/vnd.google-apps.spreadsheet",
  "text/csv": "application/vnd.google-apps.spreadsheet",
  "application/vnd.oasis.opendocument.spreadsheet": "application/vnd.google-apps.spreadsheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "application/vnd.google-apps.presentation",
  "application/vnd.ms-powerpoint": "application/vnd.google-apps.presentation",
  "application/vnd.oasis.opendocument.presentation": "application/vnd.google-apps.presentation",
};

export function googleTypeFor(mimeType: string): string {
  const target = CONVERT_TO_GOOGLE[mimeType];
  if (!target) throw new Error(`Can't convert ${mimeType} to a Google file; convertible types: ${Object.keys(CONVERT_TO_GOOGLE).join(", ")}`);
  return target;
}
const WRITE_FIELDS = "id,name,mimeType,parents,driveId,size,webViewLink,createdTime,modifiedTime";
// Base64 of this stays under the fen MCP bridge's 32 MiB message limit.
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

function asText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("name must not be empty");
  if (trimmed.length > 255) throw new Error("name must be at most 255 characters");
  return trimmed;
}

async function getParentFolder(drive: drive_v3.Drive, id: string) {
  const { data } = await drive.files.get({
    fileId: id,
    supportsAllDrives: true,
    fields: "id,name,mimeType,driveId,trashed,capabilities(canAddChildren)",
  });
  if (data.mimeType !== FOLDER_MIME_TYPE) throw new Error(`Parent ${id} is not a folder`);
  if (data.trashed) throw new Error(`Parent folder ${id} is in the trash`);
  if (data.capabilities?.canAddChildren === false) {
    throw new Error(`The current account cannot add files to folder ${id}`);
  }
  return data;
}

export async function uploadToFolder(
  drive: drive_v3.Drive,
  parentId: string,
  name: string,
  mimeType: string,
  content: Buffer,
  convertToGoogle = false,
) {
  if (content.length > MAX_UPLOAD_BYTES) {
    throw new Error(`File is ${content.length} bytes; the limit is ${MAX_UPLOAD_BYTES}`);
  }
  await getParentFolder(drive, parentId);
  const { data } = await drive.files.create({
    supportsAllDrives: true,
    fields: WRITE_FIELDS,
    // Asking for a Google type while sending Office bytes makes Drive convert the upload.
    requestBody: { name: cleanName(name), parents: [parentId], mimeType: convertToGoogle ? googleTypeFor(mimeType) : mimeType },
    media: { mimeType, body: Readable.from(content) },
  });
  return data;
}

type Attachment = { attachmentId: string; filename: string; mimeType: string; size: number };

function findAttachments(part: gmail_v1.Schema$MessagePart | undefined, out: Attachment[] = []): Attachment[] {
  if (!part) return out;
  if (part.body?.attachmentId && part.filename) {
    out.push({
      attachmentId: part.body.attachmentId,
      filename: part.filename,
      mimeType: part.mimeType ?? "application/octet-stream",
      size: part.body.size ?? 0,
    });
  }
  for (const child of part.parts ?? []) findAttachments(child, out);
  return out;
}

type Clients = { drive: drive_v3.Drive; gmail: gmail_v1.Gmail };
export const MAX_BATCH = 100;

async function createFolder({ drive }: Clients, name: string, parentInput: string) {
  const parentId = parseDriveFileId(parentInput);
  await getParentFolder(drive, parentId);
  const { data } = await drive.files.create({
    supportsAllDrives: true,
    fields: WRITE_FIELDS,
    requestBody: { name: cleanName(name), mimeType: FOLDER_MIME_TYPE, parents: [parentId] },
  });
  return data;
}

async function saveGmailAttachment(
  { drive, gmail }: Clients,
  messageId: string,
  filename: string | undefined,
  parentInput: string,
  name: string | undefined,
) {
  const message = await gmail.users.messages.get({ userId: "me", id: messageId, format: "full" });
  const attachments = findAttachments(message.data.payload ?? undefined);
  const matches = filename ? attachments.filter((a) => a.filename === filename) : attachments;
  if (matches.length !== 1) {
    throw new Error(
      `Found ${matches.length} matching attachments; available: ${attachments.map((a) => a.filename).join(", ") || "none"}`,
    );
  }
  const attachment = matches[0];
  const body = await gmail.users.messages.attachments.get({ userId: "me", messageId, id: attachment.attachmentId });
  if (!body.data.data) throw new Error("Gmail returned an empty attachment");
  const file = await uploadToFolder(drive, parseDriveFileId(parentInput), name ?? attachment.filename,
    attachment.mimeType, Buffer.from(body.data.data, "base64url"));
  return { source: { message_id: messageId, filename: attachment.filename }, file };
}

// Copies any file the account can read (drive.readonly) into a folder as a new file; the copy is
// this app's own file (drive.file), so it can be renamed, moved or edited afterwards. Folders
// can't be copied by the Drive API. The copy takes the destination's sharing, not the source's.
export async function copyFile({ drive }: Pick<Clients, "drive">, fileInput: string, parentInput: string, name?: string, convertToGoogle = false) {
  const fileId = parseDriveFileId(fileInput);
  const parentId = parseDriveFileId(parentInput);
  const { data: source } = await drive.files.get({ fileId, supportsAllDrives: true, fields: "id,name,mimeType,trashed" });
  if (source.mimeType === FOLDER_MIME_TYPE) throw new Error("Folders can't be copied; create a folder and copy its files");
  if (source.trashed) throw new Error(`File ${fileId} is in the trash`);
  await getParentFolder(drive, parentId);
  const { data } = await drive.files.copy({
    fileId,
    supportsAllDrives: true,
    fields: WRITE_FIELDS,
    requestBody: {
      name: cleanName(name ?? `Copy of ${source.name ?? fileId}`),
      parents: [parentId],
      ...(convertToGoogle ? { mimeType: googleTypeFor(source.mimeType ?? "") } : {}),
    },
  });
  return { source: { id: source.id, name: source.name }, file: data };
}

async function renameFile({ drive }: Clients, fileInput: string, name: string) {
  const { data } = await drive.files.update({
    fileId: parseDriveFileId(fileInput),
    supportsAllDrives: true,
    fields: WRITE_FIELDS,
    requestBody: { name: cleanName(name) },
  });
  return data;
}

async function moveFile({ drive }: Clients, fileInput: string, parentInput: string) {
  const fileId = parseDriveFileId(fileInput);
  const parentId = parseDriveFileId(parentInput);
  const { data: current } = await drive.files.get({ fileId, supportsAllDrives: true, fields: "id,parents,driveId" });
  const parent = await getParentFolder(drive, parentId);
  if ((current.driveId ?? null) !== (parent.driveId ?? null)) {
    throw new Error("Moves between drives are not allowed; the destination must be in the same drive");
  }
  const { data } = await drive.files.update({
    fileId,
    supportsAllDrives: true,
    addParents: parentId,
    removeParents: (current.parents ?? []).filter((id) => id !== parentId).join(",") || undefined,
    fields: WRITE_FIELDS,
    requestBody: {},
  });
  return data;
}

async function trashFile({ drive }: Clients, fileInput: string) {
  const { data } = await drive.files.update(
    { fileId: parseDriveFileId(fileInput), supportsAllDrives: true, fields: WRITE_FIELDS + ",trashed", requestBody: { trashed: true } },
    { headers: { [TRASH_HEADER]: "1" } },
  );
  return data;
}

// Runs items one at a time and keeps going after a failure, so one bad item doesn't lose the rest.
export async function runBatch<T>(items: T[], run: (item: T) => Promise<unknown>, stopOnError = false) {
  const results: Array<{ index: number; ok: boolean; result?: unknown; error?: string }> = [];
  for (const [index, item] of items.entries()) {
    try {
      results.push({ index, ok: true, result: await run(item) });
    } catch (error) {
      results.push({ index, ok: false, error: error instanceof Error ? error.message.slice(0, 500) : "Failed" });
      if (stopOnError) break;
    }
  }
  const succeeded = results.filter((r) => r.ok).length;
  return { total: items.length, succeeded, failed: results.length - succeeded, skipped: items.length - results.length, results };
}

export function registerDriveWriteTools(server: McpServer, enableTrash = false): void {
  const itemSchema = z.string().describe("A Google Drive file/folder ID or a Google Drive URL");
  const nameSchema = z.string().min(1).max(255);
  const clients = (email?: string) => {
    const account = accountFor(email);
    return { account, drive: google.drive({ version: "v3", auth: account.client }), gmail: google.gmail({ version: "v1", auth: account.client }) };
  };

  server.tool(
    "drive_create_folder",
    "Create a folder inside an existing Drive folder (My Drive or a shared drive). Returns the new folder; it does not reuse an existing folder with the same name, so check with drive_list_folder first. Available only when DRIVE_ENABLE_WRITE=true.",
    { email: accountEmailSchema, name: nameSchema, parent_id_or_url: itemSchema },
    async ({ email, name, parent_id_or_url }) => {
      const c = clients(email);
      return asText({ account_email: c.account.email, folder: await createFolder(c, name, parent_id_or_url) });
    },
  );

  server.tool(
    "drive_upload_file",
    `Upload a new file (up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB) into an existing Drive folder. Always creates a new file; never overwrites. To upload a local file, don't paste base64: pass read_from: {"content_base64": "/workspace/path/file.pdf"} and the fen bridge encodes the file. To file an email attachment, prefer drive_save_gmail_attachment. Available only when DRIVE_ENABLE_WRITE=true.`,
    {
      email: accountEmailSchema,
      name: nameSchema,
      parent_id_or_url: itemSchema,
      mime_type: z.string().min(1).describe("For example application/pdf"),
      content_base64: z.string().min(1).base64().describe("File content as base64; prefer read_from with a local file path"),
      convert_to_google: z.boolean().optional().describe("Convert an Office/OpenDocument/CSV/text upload to an editable Google Doc, Sheet or Slides file (drop the extension from name). Default false"),
    },
    async ({ email, name, parent_id_or_url, mime_type, content_base64, convert_to_google }) => {
      const c = clients(email);
      const content = Buffer.from(content_base64, "base64");
      if (content.length === 0) throw new Error("content_base64 decoded to an empty file");
      const file = await uploadToFolder(c.drive, parseDriveFileId(parent_id_or_url), name, mime_type, content, convert_to_google ?? false);
      return asText({ account_email: c.account.email, file });
    },
  );

  server.tool(
    "drive_save_gmail_attachment",
    "Copy an attachment from a Gmail message of this account straight into an existing Drive folder as a new file (content never passes through the agent). Pick the attachment by filename when the message has more than one. For several, use drive_batch. Available only when DRIVE_ENABLE_WRITE=true.",
    {
      email: accountEmailSchema,
      message_id: z.string().min(1).describe("Gmail message ID (from gmail_search)"),
      attachment_filename: z.string().optional().describe("Required when the message has several attachments"),
      parent_id_or_url: itemSchema,
      name: nameSchema.optional().describe("New file name; default the attachment's filename"),
    },
    async ({ email, message_id, attachment_filename, parent_id_or_url, name }) => {
      const c = clients(email);
      return asText({ account_email: c.account.email, ...await saveGmailAttachment(c, message_id, attachment_filename, parent_id_or_url, name) });
    },
  );

  server.tool(
    "drive_copy_file",
    "Copy a Drive file this account can read (Doc, Sheet, Form, PDF... not a folder) into an existing folder, including a shared-drive folder, as a new file with a new name. The copy belongs to this connector, so it can be renamed, moved and edited afterwards; it takes the destination folder's sharing. Comments and suggestions are not copied. Available only when DRIVE_ENABLE_WRITE=true.",
    {
      email: accountEmailSchema, file_id_or_url: itemSchema, parent_id_or_url: itemSchema,
      name: nameSchema.optional().describe("Default: \"Copy of <name>\""),
      convert_to_google: z.boolean().optional().describe("Make the copy an editable Google Doc, Sheet or Slides file when the source is Office/OpenDocument/CSV/text (e.g. a .pptx becomes Slides). Default false"),
    },
    async ({ email, file_id_or_url, parent_id_or_url, name, convert_to_google }) => {
      const c = clients(email);
      return asText({ account_email: c.account.email, ...await copyFile(c, file_id_or_url, parent_id_or_url, name, convert_to_google ?? false) });
    },
  );

  server.tool(
    "drive_rename_file",
    "Rename a Drive file or folder that this connector created (Google refuses others under the drive.file scope). Name only; content, location and sharing are unchanged. Available only when DRIVE_ENABLE_WRITE=true.",
    { email: accountEmailSchema, file_id_or_url: itemSchema, name: nameSchema },
    async ({ email, file_id_or_url, name }) => {
      const c = clients(email);
      return asText({ account_email: c.account.email, file: await renameFile(c, file_id_or_url, name) });
    },
  );

  server.tool(
    "drive_move_file",
    "Move a Drive file or folder that this connector created into another folder in the same drive (same shared drive, or both in My Drive); Google refuses files it didn't create. Available only when DRIVE_ENABLE_WRITE=true.",
    { email: accountEmailSchema, file_id_or_url: itemSchema, new_parent_id_or_url: itemSchema },
    async ({ email, file_id_or_url, new_parent_id_or_url }) => {
      const c = clients(email);
      return asText({ account_email: c.account.email, file: await moveFile(c, file_id_or_url, new_parent_id_or_url) });
    },
  );

  const operation = z.discriminatedUnion("action", [
    z.object({ action: z.literal("create_folder"), name: nameSchema, parent_id_or_url: itemSchema }).strict(),
    z.object({
      action: z.literal("save_gmail_attachment"),
      message_id: z.string().min(1),
      attachment_filename: z.string().optional(),
      parent_id_or_url: itemSchema,
      name: nameSchema.optional(),
    }).strict(),
    z.object({ action: z.literal("copy"), file_id_or_url: itemSchema, parent_id_or_url: itemSchema, name: nameSchema.optional() }).strict(),
    z.object({ action: z.literal("rename"), file_id_or_url: itemSchema, name: nameSchema }).strict(),
    z.object({ action: z.literal("move"), file_id_or_url: itemSchema, new_parent_id_or_url: itemSchema }).strict(),
  ]);
  server.tool(
    "drive_batch",
    `Run up to ${MAX_BATCH} Drive write operations in one call, in order: create_folder, save_gmail_attachment, copy, rename (own files) and move (own files, same drive). Each item reports ok/error; later items still run after a failure unless stop_on_error is true. No delete or trash. For long lists, write the operations to a file and pass them with read_from. Available only when DRIVE_ENABLE_WRITE=true.`,
    {
      email: accountEmailSchema,
      operations: z.array(operation).min(1).max(MAX_BATCH),
      stop_on_error: z.boolean().optional().describe("Default false"),
    },
    async ({ email, operations, stop_on_error }) => {
      const c = clients(email);
      const summary = await runBatch(operations, (op) => {
        switch (op.action) {
          case "create_folder": return createFolder(c, op.name, op.parent_id_or_url);
          case "save_gmail_attachment": return saveGmailAttachment(c, op.message_id, op.attachment_filename, op.parent_id_or_url, op.name);
          case "copy": return copyFile(c, op.file_id_or_url, op.parent_id_or_url, op.name);
          case "rename": return renameFile(c, op.file_id_or_url, op.name);
          case "move": return moveFile(c, op.file_id_or_url, op.new_parent_id_or_url);
        }
      }, stop_on_error ?? false);
      return asText({ account_email: c.account.email, ...summary });
    },
  );

  if (enableTrash) {
    server.tool(
      "drive_trash_file",
      "Move a Drive file or folder that this connector created to the trash (recoverable for 30 days; never deleted permanently). A person must confirm each call. Available only when DRIVE_ENABLE_TRASH=true.",
      { email: accountEmailSchema, file_id_or_url: itemSchema },
      async ({ email, file_id_or_url }) => {
        const c = clients(email);
        return asText({ account_email: c.account.email, file: await trashFile(c, file_id_or_url),
          note: "In the trash; restore it from Drive's Trash within 30 days." });
      },
    );
    server.tool(
      "drive_trash_files",
      `Move up to ${MAX_BATCH} Drive files or folders that this connector created to the trash in one call (recoverable for 30 days; never deleted permanently). A person confirms the whole list once. Each item reports ok/error. Available only when DRIVE_ENABLE_TRASH=true.`,
      { email: accountEmailSchema, file_ids_or_urls: z.array(itemSchema).min(1).max(MAX_BATCH) },
      async ({ email, file_ids_or_urls }) => {
        const c = clients(email);
        return asText({ account_email: c.account.email, ...await runBatch(file_ids_or_urls, (id) => trashFile(c, id)),
          note: "Trashed items can be restored from Drive's Trash within 30 days." });
      },
    );
  }
}
