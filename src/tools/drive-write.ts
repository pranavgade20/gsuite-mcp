import { Readable } from "node:stream";
import { google, drive_v3, gmail_v1 } from "googleapis";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { accountEmailSchema, accountFor } from "./common.js";
import { parseDriveFileId } from "./drive.js";
import { TRASH_HEADER } from "../drive-guard.js";

// Drive write tools: create folders, upload files, save Gmail attachments, rename and move.
// Under the drive.file scope, rename and move only work on items this app created.
// Deliberately no delete, trash, content overwrite or sharing tools; drive-guard.ts also refuses
// those requests at the HTTP layer.

const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
const WRITE_FIELDS = "id,name,mimeType,parents,driveId,size,webViewLink,createdTime,modifiedTime";
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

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
) {
  if (content.length > MAX_UPLOAD_BYTES) {
    throw new Error(`File is ${content.length} bytes; the limit is ${MAX_UPLOAD_BYTES}`);
  }
  await getParentFolder(drive, parentId);
  const { data } = await drive.files.create({
    supportsAllDrives: true,
    fields: WRITE_FIELDS,
    requestBody: { name: cleanName(name), parents: [parentId], mimeType },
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

export function registerDriveWriteTools(server: McpServer, enableTrash = false): void {
  const itemSchema = z.string().describe("A Google Drive file/folder ID or a Google Drive URL");
  const nameSchema = z.string().min(1).max(255);

  server.tool(
    "drive_create_folder",
    "Create a folder inside an existing Drive folder (My Drive or a shared drive). Returns the new folder; it does not reuse an existing folder with the same name, so check with drive_list_folder first. Available only when DRIVE_ENABLE_WRITE=true.",
    { email: accountEmailSchema, name: nameSchema, parent_id_or_url: itemSchema },
    async ({ email, name, parent_id_or_url }) => {
      const account = accountFor(email);
      const drive = google.drive({ version: "v3", auth: account.client });
      const parentId = parseDriveFileId(parent_id_or_url);
      await getParentFolder(drive, parentId);
      const { data } = await drive.files.create({
        supportsAllDrives: true,
        fields: WRITE_FIELDS,
        requestBody: { name: cleanName(name), mimeType: FOLDER_MIME_TYPE, parents: [parentId] },
      });
      return asText({ account_email: account.email, folder: data });
    },
  );

  server.tool(
    "drive_upload_file",
    `Upload a new file (base64 content, up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB) into an existing Drive folder. Always creates a new file; never overwrites. For large content, write the base64 to a file and pass it with read_from. To file an email attachment, prefer drive_save_gmail_attachment. Available only when DRIVE_ENABLE_WRITE=true.`,
    {
      email: accountEmailSchema,
      name: nameSchema,
      parent_id_or_url: itemSchema,
      mime_type: z.string().min(1).describe("For example application/pdf"),
      content_base64: z.string().min(1),
    },
    async ({ email, name, parent_id_or_url, mime_type, content_base64 }) => {
      const account = accountFor(email);
      const drive = google.drive({ version: "v3", auth: account.client });
      const content = Buffer.from(content_base64.replace(/\s+/g, ""), "base64");
      if (content.length === 0) throw new Error("content_base64 decoded to an empty file");
      const file = await uploadToFolder(drive, parseDriveFileId(parent_id_or_url), name, mime_type, content);
      return asText({ account_email: account.email, file });
    },
  );

  server.tool(
    "drive_save_gmail_attachment",
    "Copy an attachment from a Gmail message of this account straight into an existing Drive folder as a new file (content never passes through the agent). Pick the attachment by filename when the message has more than one. Available only when DRIVE_ENABLE_WRITE=true.",
    {
      email: accountEmailSchema,
      message_id: z.string().min(1).describe("Gmail message ID (from gmail_search)"),
      attachment_filename: z.string().optional().describe("Required when the message has several attachments"),
      parent_id_or_url: itemSchema,
      name: nameSchema.optional().describe("New file name; default the attachment's filename"),
    },
    async ({ email, message_id, attachment_filename, parent_id_or_url, name }) => {
      const account = accountFor(email);
      const gmail = google.gmail({ version: "v1", auth: account.client });
      const drive = google.drive({ version: "v3", auth: account.client });
      const message = await gmail.users.messages.get({ userId: "me", id: message_id, format: "full" });
      const attachments = findAttachments(message.data.payload ?? undefined);
      const matches = attachment_filename
        ? attachments.filter((a) => a.filename === attachment_filename)
        : attachments;
      if (matches.length !== 1) {
        throw new Error(
          `Found ${matches.length} matching attachments; available: ${attachments.map((a) => a.filename).join(", ") || "none"}`,
        );
      }
      const attachment = matches[0];
      const body = await gmail.users.messages.attachments.get({
        userId: "me",
        messageId: message_id,
        id: attachment.attachmentId,
      });
      if (!body.data.data) throw new Error("Gmail returned an empty attachment");
      const content = Buffer.from(body.data.data, "base64url");
      const file = await uploadToFolder(
        drive,
        parseDriveFileId(parent_id_or_url),
        name ?? attachment.filename,
        attachment.mimeType,
        content,
      );
      return asText({ account_email: account.email, source: { message_id, filename: attachment.filename }, file });
    },
  );

  server.tool(
    "drive_rename_file",
    "Rename a Drive file or folder that this connector created (Google refuses others under the drive.file scope). Name only; content, location and sharing are unchanged. Available only when DRIVE_ENABLE_WRITE=true.",
    { email: accountEmailSchema, file_id_or_url: itemSchema, name: nameSchema },
    async ({ email, file_id_or_url, name }) => {
      const account = accountFor(email);
      const drive = google.drive({ version: "v3", auth: account.client });
      const { data } = await drive.files.update({
        fileId: parseDriveFileId(file_id_or_url),
        supportsAllDrives: true,
        fields: WRITE_FIELDS,
        requestBody: { name: cleanName(name) },
      });
      return asText({ account_email: account.email, file: data });
    },
  );

  server.tool(
    "drive_move_file",
    "Move a Drive file or folder that this connector created into another folder in the same drive (same shared drive, or both in My Drive); Google refuses files it didn't create. Available only when DRIVE_ENABLE_WRITE=true.",
    { email: accountEmailSchema, file_id_or_url: itemSchema, new_parent_id_or_url: itemSchema },
    async ({ email, file_id_or_url, new_parent_id_or_url }) => {
      const account = accountFor(email);
      const drive = google.drive({ version: "v3", auth: account.client });
      const fileId = parseDriveFileId(file_id_or_url);
      const parentId = parseDriveFileId(new_parent_id_or_url);
      const { data: current } = await drive.files.get({
        fileId,
        supportsAllDrives: true,
        fields: "id,parents,driveId",
      });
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
      return asText({ account_email: account.email, file: data });
    },
  );

  if (enableTrash) server.tool(
    "drive_trash_file",
    "Move a Drive file or folder that this connector created to the trash (recoverable for 30 days; never deleted permanently). A person must confirm each call. Available only when DRIVE_ENABLE_TRASH=true.",
    { email: accountEmailSchema, file_id_or_url: itemSchema },
    async ({ email, file_id_or_url }) => {
      const account = accountFor(email);
      const drive = google.drive({ version: "v3", auth: account.client });
      const { data } = await drive.files.update(
        { fileId: parseDriveFileId(file_id_or_url), supportsAllDrives: true, fields: WRITE_FIELDS + ",trashed", requestBody: { trashed: true } },
        { headers: { [TRASH_HEADER]: "1" } },
      );
      return asText({ account_email: account.email, file: data, note: "In the trash; restore it from Drive's Trash within 30 days." });
    },
  );
}
