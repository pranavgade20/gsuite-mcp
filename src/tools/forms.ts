import { google, forms_v1 } from "googleapis";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { accountEmailSchema, accountFor } from "./common.js";

function asText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

// Accepts a form ID or an editor URL (docs.google.com/forms/d/<id>/edit). Responder links
// (/forms/d/e/<publishedId>/viewform and forms.gle short links) don't carry the form ID.
export function parseFormId(input: string): string {
  const value = input.trim();
  if (/^[A-Za-z0-9_-]+$/.test(value)) return value;

  try {
    const url = new URL(value);
    const match = url.pathname.match(/^\/forms\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)(?:\/|$)/);
    if (["https:", "http:"].includes(url.protocol) && url.hostname === "docs.google.com" && match && match[1] !== "e") {
      return match[1];
    }
  } catch {
    // Give the caller a parameter-specific error below.
  }
  throw new Error(
    "Expected a Google Forms form ID or an editor URL (docs.google.com/forms/d/<id>/edit). " +
    "Responder links (/forms/d/e/... or forms.gle) don't contain the form ID; find the form with drive_search_files.",
  );
}

type FormsContext = { forms: forms_v1.Forms; client: ReturnType<typeof accountFor>["client"] };

async function withForms(email: string | undefined, action: (ctx: FormsContext) => Promise<unknown>) {
  const account = accountFor(email);
  const forms = google.forms({ version: "v1", auth: account.client });
  try {
    return asText({ account_email: account.email, ...(await action({ forms, client: account.client }) as object) });
  } catch (error) {
    const apiError = error as {
      response?: { data?: { error?: {
        errors?: Array<{ reason?: string }>;
        details?: Array<{ reason?: string }>;
      } } };
    } | null;
    const details = apiError?.response?.data?.error;
    const reasons = [...(details?.errors ?? []), ...(details?.details ?? [])].map((item) => item.reason);
    if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || reasons.includes("insufficientPermissions")) {
      throw new Error(
        `Google Forms permission is missing for ${account.email}. Call setup_auth with this email ` +
        "and complete consent for the requested scopes, then retry.",
      );
    }
    if (reasons.includes("SERVICE_DISABLED") || reasons.includes("accessNotConfigured")) {
      throw new Error("Enable the Google Forms API in the OAuth client's Google Cloud project, then retry.");
    }
    throw error;
  }
}

export function registerFormsTools(server: McpServer, enableWrite = false): void {
  const formSchema = z.string().min(1).describe(
    "Google Forms form ID or editor URL (docs.google.com/forms/d/<id>/edit). Find forms with drive_search_files using mimeType = 'application/vnd.google-apps.form'.",
  );

  server.tool(
    "forms_get_form",
    "Get a Google Form: title, description, settings, items (questions, sections, images) with their itemIds and questionIds, revisionId, responderUri, publish state and linked response sheet.",
    { email: accountEmailSchema, form_id_or_url: formSchema },
    async ({ email, form_id_or_url }) => withForms(email, async ({ forms }) => {
      const result = await forms.forms.get({ formId: parseFormId(form_id_or_url) });
      return { form: result.data };
    }),
  );

  server.tool(
    "forms_list_responses",
    "List a form's responses (answers keyed by questionId; match them to questions with forms_get_form). Responses can hold personal data: don't copy them into files or memory. Use filter 'timestamp > 2026-01-01T00:00:00Z' for recent ones; paginate with page_token.",
    {
      email: accountEmailSchema,
      form_id_or_url: formSchema,
      filter: z.string().min(1).optional().describe("Only 'timestamp > T' or 'timestamp >= T' (RFC3339 UTC) is supported"),
      page_size: z.number().int().min(1).max(5000).optional().describe("Default 500"),
      page_token: z.string().min(1).optional(),
    },
    async ({ email, form_id_or_url, filter, page_size, page_token }) => withForms(email, async ({ forms }) => {
      const result = await forms.forms.responses.list({
        formId: parseFormId(form_id_or_url),
        filter,
        pageSize: page_size ?? 500,
        pageToken: page_token,
      });
      return { responses: result.data.responses ?? [], next_page_token: result.data.nextPageToken };
    }),
  );

  server.tool(
    "forms_get_response",
    "Get one form response by responseId.",
    { email: accountEmailSchema, form_id_or_url: formSchema, response_id: z.string().min(1) },
    async ({ email, form_id_or_url, response_id }) => withForms(email, async ({ forms }) => {
      const result = await forms.forms.responses.get({ formId: parseFormId(form_id_or_url), responseId: response_id });
      return { response: result.data };
    }),
  );

  if (!enableWrite) return;

  server.tool(
    "forms_create_form",
    "Create a Google Form (lands in the account's My Drive). The API sets only the title here: add the description, settings and questions with forms_batch_update. New API-created forms may be unpublished; use forms_set_publish_settings to accept responses. Available only when FORMS_ENABLE_WRITE=true.",
    {
      email: accountEmailSchema,
      title: z.string().trim().min(1).describe("Title shown to responders"),
      document_title: z.string().trim().min(1).optional().describe("File name in Drive; defaults to the title"),
    },
    async ({ email, title, document_title }) => withForms(email, async ({ forms }) => {
      const result = await forms.forms.create({ requestBody: { info: { title, documentTitle: document_title ?? title } } });
      const formId = result.data.formId;
      return { form: result.data, edit_url: formId ? `https://docs.google.com/forms/d/${formId}/edit` : undefined };
    }),
  );

  server.tool(
    "forms_batch_update",
    "Apply Google Forms API batchUpdate requests: createItem, updateItem, moveItem, deleteItem, updateFormInfo, updateSettings (e.g. quiz mode, email collection). Use Forms API Request objects; item locations are zero-based indexes from forms_get_form. Every update needs an updateMask, e.g. {updateFormInfo: {info: {description: '...'}, updateMask: 'description'}}. Pass the form's revisionId as required_revision_id to fail instead of overwriting someone's concurrent edit. Available only when FORMS_ENABLE_WRITE=true.",
    {
      email: accountEmailSchema,
      form_id_or_url: formSchema,
      requests: z.array(z.record(z.unknown())).min(1),
      include_form_in_response: z.boolean().optional().describe("Default false"),
      required_revision_id: z.string().min(1).optional(),
    },
    async ({ email, form_id_or_url, requests, include_form_in_response, required_revision_id }) =>
      withForms(email, async ({ forms }) => {
        const result = await forms.forms.batchUpdate({
          formId: parseFormId(form_id_or_url),
          requestBody: {
            requests: requests as forms_v1.Schema$Request[],
            includeFormInResponse: include_form_in_response ?? false,
            writeControl: required_revision_id ? { requiredRevisionId: required_revision_id } : undefined,
          },
        });
        return { result: result.data };
      }),
  );

  server.tool(
    "forms_set_publish_settings",
    "Publish or unpublish a form and open or close it to responses. is_published=false hides the form from responders; is_accepting_responses=false keeps it visible but closed. Sharing who may respond is not changed. Available only when FORMS_ENABLE_WRITE=true.",
    {
      email: accountEmailSchema,
      form_id_or_url: formSchema,
      is_published: z.boolean(),
      is_accepting_responses: z.boolean().optional().describe("Defaults to is_published"),
    },
    async ({ email, form_id_or_url, is_published, is_accepting_responses }) =>
      withForms(email, async ({ client }) => {
        // Not in the bundled googleapis client yet, so call the REST method directly.
        const formId = parseFormId(form_id_or_url);
        const result = await client.request({
          url: `https://forms.googleapis.com/v1/forms/${encodeURIComponent(formId)}:setPublishSettings`,
          method: "POST",
          data: {
            publishSettings: {
              publishState: { isPublished: is_published, isAcceptingResponses: is_accepting_responses ?? is_published },
            },
            updateMask: "publishState",
          },
        });
        return { result: result.data };
      }),
  );
}
