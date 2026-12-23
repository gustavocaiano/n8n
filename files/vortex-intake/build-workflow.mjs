import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const target = new URL('workflows/vortex-intake.workflow.json', root);
const code = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const current = JSON.parse(readFileSync(target, 'utf8'));
const original = (name) => current.nodes.find((node) => node.name === name);
const webhook = original('Webhook');
webhook.parameters = { httpMethod: 'POST', path: 'vortex-feedback', authentication: 'headerAuth', responseMode: 'responseNode', options: { ignoreBots: false } };
webhook.position = [0, 240];
const config = original('Config');
config.parameters = { assignments: { assignments: [
  { id: 'intake-url', name: 'intakeUrl', value: 'http://vortex-intake:8086/intake', type: 'string' },
  // The VRTX project (same values as the adapter): the Triagelio event reads the new work item's reference.
  { id: 'plane-url', name: 'planeUrl', value: 'https://plane.nforensic.site', type: 'string' },
  { id: 'plane-workspace', name: 'planeWorkspace', value: 'novaforensic', type: 'string' },
  { id: 'plane-project', name: 'planeProject', value: '5f28cbf4-ad80-4914-90f3-ad09b2e21080', type: 'string' },
  ...config.parameters.assignments.assignments.filter((assignment) => ['telegramChatId', 'notifyEmail'].includes(assignment.name)),
] }, includeOtherFields: true, options: {} };
config.position = [220, 240];
function node(name, type, version, parameters, x, y = 240, extra = {}) {
  return { id: `vortex-intake-${name.toLowerCase().replace(/[^a-z0-9]/g, '-')}`, name,
    type: `n8n-nodes-base.${type}`, typeVersion: version, position: [x, y], parameters, ...extra };
}
function condition(name, field, x, y = 240) {
  return node(name, 'if', 2.2, { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
    conditions: [{ id: field, leftValue: `={{ $json.${field} }}`, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
    combinator: 'and' }, options: {} }, x, y);
}
// parts: binary fields sent as multipart files, in addition to the payload text part.
function http(name, parts, y) {
  const multipart = parts.length > 0;
  // Logs requests may take longer: Vortex waits 60s, the adapter budget is 45s.
  const timeout = parts.includes('logs') ? 50000 : 22000;
  return node(name, 'httpRequest', 4.2, {
    method: 'POST', url: "={{ $('Config').first().json.intakeUrl }}",
    // Same pattern as the Plane key: the value lives in the n8n container env, never in JSON.
    sendHeaders: true, headerParameters: { parameters: [
      { name: 'X-Vortex-Intake-Token', value: '={{ $env.VORTEX_INTAKE_TOKEN }}' },
    ] }, sendBody: true,
    ...(multipart ? { contentType: 'multipart-form-data', bodyParameters: { parameters: [
      { parameterType: 'formData', name: 'payload', value: '={{ JSON.stringify($json.payload) }}' },
      ...parts.map((part) => ({ parameterType: 'formBinaryData', name: part, inputDataFieldName: part })),
    ] } } : { contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.payload) }}' }),
    options: { timeout, redirect: { redirect: { followRedirects: false } },
      response: { response: { fullResponse: true, neverError: true, responseFormat: 'json' } } },
  }, 1280, y, { retryOnFail: false, onError: 'continueRegularOutput' });
}
const note = original('Sticky Note - Setup');
note.parameters.content = '## Vortex feedback v2 → Plane\n\nSynchronous v2 + private logs. Production status: files/vortex-intake/deployment-status.md.\n\nSee files/vortex-intake/README.md for deployment, credentials, recovery and tests.\n\nSame public URL/token. JSON legacy + JSON v2; multipart payload + attachment and/or logs (bug only).\nV2: only HTTP 200 completed after issue + every file (attachment, logs) is confirmed. Legacy JSON retains early202 (no delivery guarantee).\n\nPrivate adapter uses a SQLite ledger and a single-instance lock; client retains bytes on failure.\nWebhook uses Vortex Shared Secret; adapter header X-Vortex-Intake-Token comes from $env.VORTEX_INTAKE_TOKEN.\nNever enable blind HTTP retries.\n\nTelegram: after a CONFIRMED intake, Build Telegram message → Telegram run AFTER the response to Vortex, errors ignored (they never affect the intake). The chat id (Config) and the bot credential live only in n8n, never in git; the placeholder keeps it silent.\nEmail remains disabled and disconnected.\n\nTriagelio: with TRIAGE_DESTINATION=triagelio, after a CONFIRMED intake and after the response, Build Triagelio event → Read Vortex work item → Sign Triagelio event → Deliver to Triagelio (OpenBot routine; type, VRTX reference and IDs only) → Record Triagelio delivery. Retries there are safe: OpenBot deduplicates by delivery ID. Failures are logged to the n8n journal and never affect the intake.';
note.position = [0, -260];
note.parameters.width = 720;
note.parameters.height = 520;
// Email stays an unwired template. Telegram is live: it is rebuilt from its previous node so ids and
// the credential binding survive, and so a second run of this script (--check) yields the same file.
const disabled = ['Email (desativado)'].map((name) => {
  const n = original(name); n.disabled = true; n.position = [280, 740]; return n;
});
const telegramBase = original('Telegram') ?? original('Telegram (desativado)');
const telegram = { id: telegramBase.id, name: 'Telegram', type: telegramBase.type, typeVersion: telegramBase.typeVersion,
  position: [2380, 240],
  parameters: { resource: 'message', operation: 'sendMessage', chatId: "={{ $('Config').first().json.telegramChatId }}",
    text: '={{ $json.notifyText }}',
    // HTML parse mode is explicit because the node applies Markdown otherwise; notify.js escapes user text for it.
    // No n8n footer, and no link preview fetching the customer's instance URL.
    additionalFields: { appendAttribution: false, disable_web_page_preview: true, parse_mode: 'HTML' } },
  credentials: telegramBase.credentials,
  // A Telegram outage must never turn a confirmed intake into an error, nor trigger a blind retry.
  retryOnFail: false, onError: 'continueRegularOutput' };
const notifier = node('Build Telegram message', 'code', 2, { mode: 'runOnceForAllItems', jsCode: code('notify.js') }, 2160, 240,
  { retryOnFail: false, onError: 'continueRegularOutput' });
// The Triagelio branch sits below Telegram, so n8n runs it second. Every node continues on error:
// a failure there must never stop the Telegram notice nor touch the answer already sent.
const isolated = { retryOnFail: false, onError: 'continueRegularOutput' };
const triageCode = (name, file, x) => node(name, 'code', 2, { mode: 'runOnceForAllItems', jsCode: code(file) }, x, 440, isolated);
const triageResponse = (responseFormat) => ({ timeout: 5000, redirect: { redirect: { followRedirects: false } },
  response: { response: { fullResponse: true, neverError: false, responseFormat } } });
const triage = [
  triageCode('Build Triagelio event', 'triagelio-event.js', 2160),
  node('Read Vortex work item', 'httpRequest', 4.2, { method: 'GET', url: '={{ $json.issueUrl }}',
    sendQuery: true, queryParameters: { parameters: [
      { name: 'fields', value: 'id,sequence_id,project' }, { name: 'expand', value: 'project' },
    ] },
    sendHeaders: true, headerParameters: { parameters: [
      { name: 'Accept', value: 'application/json' },
      { name: 'X-Api-Key', value: '={{ $env.VORTEX_INTAKE_PLANE_API_KEY }}' },
    ] }, options: triageResponse('json') }, 2380, 440,
  { retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: 'continueRegularOutput' }),
  triageCode('Sign Triagelio event', 'triagelio-sign.js', 2600),
  // Unlike the adapter calls, a retry here cannot duplicate anything: OpenBot answers 200 to a
  // delivery ID it already has. The signed timestamp stays well inside its 5 minute window.
  node('Deliver to Triagelio', 'httpRequest', 4.2, { method: 'POST', url: '={{ $json.url }}',
    sendBody: true, contentType: 'raw', rawContentType: 'application/json', body: '={{ $json.body }}',
    sendHeaders: true, specifyHeaders: 'json', jsonHeaders: '={{ JSON.stringify($json.headers) }}',
    options: triageResponse('autodetect') }, 2820, 440,
  { retryOnFail: true, maxTries: 3, waitBetweenTries: 5000, onError: 'continueRegularOutput' }),
  triageCode('Record Triagelio delivery', 'triagelio-result.js', 3040),
  // Vortex sends each request once. When OpenBot is off, another workflow repeats the event for a day.
  node('Keep trying for a day', 'executeWorkflow', 1.2, { mode: 'each', options: { waitForSubWorkflow: false },
    workflowId: { __rl: true, mode: 'id', value: 'TriagelioDeliveryV1' } }, 3260, 440, isolated),
];
const nodes = [note, webhook, config,
  node('Normalize request', 'code', 2, { mode: 'runOnceForAllItems', jsCode: code('normalize.js') }, 440),
  condition('Valid transport?', 'valid', 660), condition('Legacy client?', 'legacy', 800),
  node('Legacy received', 'respondToWebhook', 1.5, { respondWith: 'json', responseBody: '{"status":"received"}', options: { responseCode: 202 } }, 880, -40),
  condition('Has files?', 'hasBinary', 880), condition('Has attachment?', 'hasAttachment', 960, 100),
  condition('Attachment and logs?', 'hasLogs', 1040, 0),
  http('Deliver attachment and logs', ['attachment', 'logs'], -100), http('Deliver with attachment', ['attachment'], 60),
  http('Deliver logs', ['logs'], 220), http('Deliver JSON', [], 400),
  node('Validate confirmation', 'code', 2, { mode: 'runOnceForAllItems', jsCode: code('response.js') }, 1500),
  condition('V2 response?', 'v2', 1720),
  node('Respond to Vortex', 'respondToWebhook', 1.5, { respondWith: 'json', responseBody: '={{ JSON.stringify($json.response) }}',
    options: { responseCode: '={{ $json.httpStatus }}', responseHeaders: { entries: [
      { name: 'Cache-Control', value: 'no-store' }, { name: 'Retry-After', value: "={{ $json.retryAfter || '0' }}" },
    ] } } }, 1940), notifier, telegram, ...triage, ...disabled];
const connections = {};
function edge(from, to, output = 0) {
  connections[from] ??= { main: [] };
  while (connections[from].main.length <= output) connections[from].main.push([]);
  connections[from].main[output].push({ node: to, type: 'main', index: 0 });
}
edge('Webhook', 'Config'); edge('Config', 'Normalize request'); edge('Normalize request', 'Valid transport?');
edge('Valid transport?', 'Legacy client?'); edge('Valid transport?', 'Respond to Vortex', 1);
edge('Legacy client?', 'Legacy received'); edge('Legacy client?', 'Has files?', 1);
edge('Legacy received', 'Has files?');
edge('Has files?', 'Has attachment?'); edge('Has files?', 'Deliver JSON', 1);
edge('Has attachment?', 'Attachment and logs?'); edge('Has attachment?', 'Deliver logs', 1);
edge('Attachment and logs?', 'Deliver attachment and logs'); edge('Attachment and logs?', 'Deliver with attachment', 1);
for (const name of ['Deliver attachment and logs', 'Deliver with attachment', 'Deliver logs', 'Deliver JSON']) edge(name, 'Validate confirmation');
edge('Validate confirmation', 'V2 response?'); edge('V2 response?', 'Respond to Vortex');
// Notify only after the answer to Vortex went out (v2) or after the legacy completion (v2 = false branch).
edge('Respond to Vortex', 'Build Telegram message'); edge('V2 response?', 'Build Telegram message', 1);
edge('Build Telegram message', 'Telegram');
edge('Respond to Vortex', 'Build Triagelio event'); edge('V2 response?', 'Build Triagelio event', 1);
edge('Build Triagelio event', 'Read Vortex work item'); edge('Read Vortex work item', 'Sign Triagelio event');
edge('Sign Triagelio event', 'Deliver to Triagelio'); edge('Deliver to Triagelio', 'Record Triagelio delivery');
edge('Record Triagelio delivery', 'Keep trying for a day');
const candidate = { name: current.name, nodes, connections,
  settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none', saveManualExecutions: false, saveExecutionProgress: false },
  meta: { templateCredsSetupCompleted: false } };
const output = JSON.stringify(candidate, null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (output !== readFileSync(target, 'utf8')) throw new Error('Workflow differs from sources; run build-workflow.mjs');
} else writeFileSync(target, output);
