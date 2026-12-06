import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Isolated fake account; no test can refresh real credentials or call Google.
const configDir = await mkdtemp(join(tmpdir(), "gsuite-mcp-forms-"));
process.env.GMAIL_MCP_CONFIG_DIR = configDir;
await writeFile(join(configDir, "token.json"), JSON.stringify({
  version: 2,
  accounts: { "only@example.com": { access_token: "fake", scope: "https://www.googleapis.com/auth/forms.body" } },
}));
const { initAuth, getAccount } = await import("../src/auth.js");
const { parseFormId, registerFormsTools } = await import("../src/tools/forms.js");
const { scopesFor } = await import("../src/config.js");
await initAuth();
after(() => rm(configDir, { recursive: true, force: true }));

const calls: Array<{ url: string; method: string; params: any; data: any }> = [];
let response: unknown;
let apiError: unknown;
getAccount("only@example.com").client.request = (async (options: any) => {
  calls.push({ url: String(options.url), method: options.method, params: options.params, data: options.data });
  if (apiError) throw apiError;
  return { data: response };
}) as any;

async function withClient(action: (client: Client) => Promise<void>, enableWrite = true) {
  calls.length = 0;
  response = {};
  apiError = undefined;
  const server = new McpServer({ name: "forms-test", version: "1.0.0" });
  registerFormsTools(server, enableWrite);
  const client = new Client({ name: "forms-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await action(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const target = { form_id_or_url: "https://docs.google.com/forms/d/form_123/edit#responses" };
function output(result: any) {
  assert.ok(!result.isError, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

test("IDs and editor URLs select a form; responder links and other hosts are refused", () => {
  assert.equal(parseFormId(" form_123-Z "), "form_123-Z");
  assert.equal(parseFormId(target.form_id_or_url), "form_123");
  assert.equal(parseFormId("https://docs.google.com/forms/u/1/d/form_123/viewform"), "form_123");
  for (const value of ["", "not a url", "https://other.example/forms/d/form/edit",
    "https://docs.google.com/forms/d/e/1FAIpQL/viewform", "https://forms.gle/abc123"]) {
    assert.throws(() => parseFormId(value), /form ID/);
  }
});

test("Forms scopes are read-only unless Forms write mode is on", () => {
  const read = scopesFor().filter((scope) => scope.includes("/forms"));
  assert.deepEqual(read, ["https://www.googleapis.com/auth/forms.body.readonly", "https://www.googleapis.com/auth/forms.responses.readonly"]);
  const write = scopesFor({ enableFormsWrite: true }).filter((scope) => scope.includes("/forms"));
  assert.deepEqual(write, ["https://www.googleapis.com/auth/forms.body", "https://www.googleapis.com/auth/forms.responses.readonly"]);
});

test("read tools fetch the form and paginated, filtered responses; write tools need the flag", async () => {
  await withClient(async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.deepEqual(names.sort(), ["forms_get_form", "forms_get_response", "forms_list_responses"]);

    response = { formId: "form_123", items: [{ itemId: "a" }] };
    const form = output(await client.callTool({ name: "forms_get_form", arguments: target }));
    assert.equal(form.account_email, "only@example.com");
    assert.equal(form.form.items[0].itemId, "a");
    assert.ok(calls[0].url.endsWith("/v1/forms/form_123"));

    response = { responses: [{ responseId: "r1" }], nextPageToken: "next" };
    const list = output(await client.callTool({ name: "forms_list_responses", arguments: {
      ...target, filter: "timestamp > 2026-12-01T00:00:00Z",
    } }));
    assert.equal(list.next_page_token, "next");
    assert.ok(calls[1].url.endsWith("/v1/forms/form_123/responses"));
    assert.equal(calls[1].params.filter, "timestamp > 2026-12-01T00:00:00Z");
    assert.equal(calls[1].params.pageSize, 500);

    output(await client.callTool({ name: "forms_get_response", arguments: { ...target, response_id: "r1" } }));
    assert.ok(calls[2].url.endsWith("/v1/forms/form_123/responses/r1"));
  }, false);
});

test("create, batch update with revision control, and publish settings send the right requests", async () => {
  await withClient(async (client) => {
    response = { formId: "new_form", responderUri: "https://docs.google.com/forms/d/e/x/viewform" };
    const created = output(await client.callTool({ name: "forms_create_form", arguments: { title: "Feedback" } }));
    assert.equal(created.edit_url, "https://docs.google.com/forms/d/new_form/edit");
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].data, { info: { title: "Feedback", documentTitle: "Feedback" } });

    const requests = [{ createItem: { item: { title: "Name?", questionItem: { question: { textQuestion: {} } } }, location: { index: 0 } } }];
    response = { replies: [{ createItem: { itemId: "i1" } }] };
    output(await client.callTool({ name: "forms_batch_update", arguments: { ...target, requests, required_revision_id: "rev9" } }));
    assert.ok(calls[1].url.endsWith("/v1/forms/form_123:batchUpdate"));
    assert.deepEqual(calls[1].data.requests, requests);
    assert.deepEqual(calls[1].data.writeControl, { requiredRevisionId: "rev9" });

    response = {};
    output(await client.callTool({ name: "forms_set_publish_settings", arguments: { ...target, is_published: true } }));
    assert.equal(calls[2].url, "https://forms.googleapis.com/v1/forms/form_123:setPublishSettings");
    assert.deepEqual(calls[2].data, {
      publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } }, updateMask: "publishState",
    });
  });
});

test("missing scope and disabled API give actionable errors", async () => {
  await withClient(async (client) => {
    apiError = { response: { data: { error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } } } };
    const scoped = await client.callTool({ name: "forms_get_form", arguments: target }) as any;
    assert.ok(scoped.isError);
    assert.match(scoped.content[0].text, /setup_auth/);
    apiError = { response: { data: { error: { errors: [{ reason: "accessNotConfigured" }] } } } };
    const disabled = await client.callTool({ name: "forms_get_form", arguments: target }) as any;
    assert.match(disabled.content[0].text, /Enable the Google Forms API/);
  });
});
