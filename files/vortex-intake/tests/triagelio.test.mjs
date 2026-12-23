import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { payload, issueId } from './helpers.mjs';

const raw = readFileSync(new URL('../../../workflows/vortex-intake.workflow.json', import.meta.url), 'utf8');
const workflow = JSON.parse(raw);
const byName = (name) => workflow.nodes.find((node) => node.name === name);
const config = Object.fromEntries(byName('Config').parameters.assignments.assignments.map(({ name, value }) => [name, value]));
const env = {
  TRIAGE_DESTINATION: 'triagelio',
  TRIAGELIO_WEBHOOK_URL: 'https://hooks.example.invalid/v1/webhooks/fixture-route',
  TRIAGELIO_WEBHOOK_SECRET: 'whsec_fixture-triagelio-0123456789abcdefghij',
  VORTEX_INTAKE_PLANE_API_KEY: 'fixture-plane-key',
};
const workItem = { id: issueId, sequence_id: 35,
  project: { id: config.planeProject, identifier: 'VRTX', name: 'Vortex', description: 'project text stays out' } };
const expected = {
  event_type: 'vortex.request.created',
  event_id: 'vortex.request.created:VRTX-35',
  ticket_reference: 'VRTX-35',
  plane_work_item_id: issueId,
  request_id: payload.request_id,
};

// Same approach as notify.test.mjs: run the stored Code node with fake n8n globals.
function run(name, { input, refs = {}, environment = env } = {}) {
  const logs = [];
  const result = vm.runInNewContext(`(function(){${byName(name).parameters.jsCode}\n})()`, {
    $input: { first: () => input },
    $: (ref) => ({ first: () => refs[ref] }),
    $env: environment,
    require: (id) => { assert.equal(id, 'crypto'); return crypto; },
    console: { log: (...args) => logs.push(args.join(' ')) },
  });
  return { items: JSON.parse(JSON.stringify(result)), logs: logs.map((line) => JSON.parse(line)) };
}

const valid = (p = payload) => ({ valid: true, payload: p, legacy: false, hasBinary: false, hasAttachment: false, hasLogs: false });
const confirmed = (extra = {}) => ({ v2: true, httpStatus: 200,
  response: { schema_version: 2, request_id: payload.request_id, status: 'completed', work_item_id: issueId,
    attachment_id: null, logs_ref: null, ...extra } });
function build({ request = valid(), outcome = confirmed(), environment = env, configuration = config } = {}) {
  return run('Build Triagelio event', { environment, refs: {
    'Normalize request': request && { json: request },
    'Validate confirmation': outcome && { json: outcome },
    Config: { json: configuration },
  } });
}
function sign(read, { candidate = build().items[0].json, environment = env } = {}) {
  return run('Sign Triagelio event', { input: { json: read }, environment, refs: {
    'Build Triagelio event': { json: candidate },
    Config: { json: config },
  } });
}
function record(result) {
  return run('Record Triagelio delivery', { input: { json: result }, refs: {
    'Sign Triagelio event': sign({ statusCode: 200, body: workItem }).items[0],
  } });
}

test('off unless TRIAGE_DESTINATION=triagelio: Vortex keeps working as today', () => {
  for (const TRIAGE_DESTINATION of [undefined, '', '  ', 'hermes', ' Hermes ']) {
    assert.deepEqual(build({ environment: { ...env, TRIAGE_DESTINATION } }), { items: [], logs: [] });
  }
});

test('only a confirmed intake builds an event, after the answer to Vortex', () => {
  for (const outcome of [
    { v2: true, httpStatus: 502, response: { status: 'error', code: 'intake_unavailable' } },
    { v2: false, httpStatus: 200, response: { status: 'ignored' } },
    { v2: true, httpStatus: 202, response: { status: 'completed', work_item_id: issueId } },
    { v2: true, httpStatus: 200, response: { status: 'completed', work_item_id: 'not-a-uuid' } },
    null, {},
  ]) assert.deepEqual(build({ outcome }), { items: [], logs: [] });
  // Valid transport? (false) → Respond to Vortex: the delivery never ran. null stands for a node that did not run.
  assert.deepEqual(build({ request: { valid: false }, outcome: null }), { items: [], logs: [] });
  assert.deepEqual(build({ request: null }), { items: [], logs: [] });
});

test('a confirmed intake reads its work item from the VRTX project to learn the reference', () => {
  const upper = payload.request_id.toUpperCase();
  const { items, logs } = build({ outcome: confirmed({ request_id: upper, work_item_id: issueId.toUpperCase() }) });
  assert.deepEqual(logs, []);
  assert.deepEqual(items, [{ json: {
    issueUrl: `https://plane.nforensic.site/api/v1/workspaces/novaforensic/projects/${config.planeProject}/work-items/${issueId}/`,
    workItemId: issueId,
    requestId: payload.request_id,
  } }]);
  // Legacy clients have no request ID.
  const legacy = { v2: false, httpStatus: 200, response: { status: 'completed', work_item_id: issueId } };
  assert.equal(build({ outcome: legacy }).items[0].json.requestId, undefined);

  const read = byName('Read Vortex work item').parameters;
  assert.equal(read.method, 'GET');
  assert.deepEqual(read.queryParameters.parameters, [
    { name: 'fields', value: 'id,sequence_id,project' }, { name: 'expand', value: 'project' },
  ]);
  assert.deepEqual(read.headerParameters.parameters, [
    { name: 'Accept', value: 'application/json' },
    { name: 'X-Api-Key', value: '={{ $env.VORTEX_INTAKE_PLANE_API_KEY }}' },
  ]);
});

test('a wrong or missing setting is logged once per intake and sends nothing', () => {
  assert.deepEqual(build({ environment: { ...env, TRIAGE_DESTINATION: 'openbot' } }),
    { items: [], logs: [{ event: 'triagelio_delivery_failed', reason: 'destination_invalid' }] });
  for (const override of [
    { TRIAGELIO_WEBHOOK_URL: undefined },
    { TRIAGELIO_WEBHOOK_URL: 'http://hooks.example.invalid/v1/webhooks/fixture-route' },
    { TRIAGELIO_WEBHOOK_URL: 'https://hooks.example.invalid/v1/webhooks/fixture-route#token' },
    { TRIAGELIO_WEBHOOK_SECRET: undefined },
    { TRIAGELIO_WEBHOOK_SECRET: 'fixture-triagelio-0123456789abcdefghij' },
    { VORTEX_INTAKE_PLANE_API_KEY: '' },
  ]) {
    assert.deepEqual(build({ environment: { ...env, ...override } }),
      { items: [], logs: [{ event: 'triagelio_delivery_failed', reason: 'triagelio_unconfigured' }] }, JSON.stringify(override));
  }
  for (const override of [{ planeUrl: 'http://plane.invalid' }, { planeUrl: 'https://plane.invalid/' },
    { planeWorkspace: '../other' }, { planeProject: 'VRTX' }]) {
    assert.deepEqual(build({ configuration: { ...config, ...override } }).logs,
      [{ event: 'triagelio_delivery_failed', reason: 'triagelio_unconfigured' }], JSON.stringify(override));
  }
});

test('the OpenBot event carries the VRTX reference and IDs, signed with the routine secret', () => {
  const { items: [item], logs } = sign({ statusCode: 200, body: workItem });
  assert.deepEqual(logs, []);
  const { url, body, eventId, headers } = item.json;
  assert.equal(url, env.TRIAGELIO_WEBHOOK_URL);
  assert.equal(body, JSON.stringify({ type: expected.event_type, data: expected }));
  assert.equal(eventId, expected.event_id);
  const { 'X-OpenBot-Timestamp': timestamp, 'X-OpenBot-Signature': signature, ...rest } = headers;
  assert.deepEqual(rest, { 'X-OpenBot-Delivery-Id': expected.event_id });
  assert.ok(Math.abs(Number(timestamp) - Math.floor(Date.now() / 1000)) <= 2);
  const hmac = crypto.createHmac('sha256', env.TRIAGELIO_WEBHOOK_SECRET).update(`${timestamp}.${eventId}.${body}`).digest('hex');
  assert.equal(signature, `sha256=${hmac}`);
  assert.match(eventId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
  // Nothing written by the requester or about the project leaves n8n.
  for (const text of [payload.title, payload.description, payload.user.name, workItem.project.name, workItem.project.description]) {
    assert.ok(!body.includes(text), text);
  }

  // A replayed intake gets the same delivery ID and body: OpenBot answers 200 and starts no run.
  assert.equal(sign({ statusCode: 200, body: workItem }).items[0].json.body, body);
  const { requestId, ...legacy } = build().items[0].json;
  const { request_id, ...withoutRequest } = expected;
  assert.equal(sign({ statusCode: 200, body: workItem }, { candidate: legacy }).items[0].json.body,
    JSON.stringify({ type: expected.event_type, data: withoutRequest }));
});

test('a failed or unexpected Plane read is logged and sends nothing', () => {
  for (const [read, http_status] of [
    [{ error: { status: 404, message: '404 - not found' } }, 404],
    [{ error: { statusCode: 404, message: '404 - not found' } }, 404],
    [{ error: { code: 'ECONNABORTED' } }, null],
    [{ statusCode: 500, body: {} }, 500],
    [{}, null],
  ]) {
    assert.deepEqual(sign(read), { items: [], logs: [{ event: 'triagelio_delivery_failed', reason: 'plane_unavailable',
      plane_work_item_id: issueId, http_status }] });
  }
  for (const body of [
    { ...workItem, id: '37b14dc6-ef98-4dfc-a337-000000000001' },
    { ...workItem, sequence_id: 0 }, { ...workItem, sequence_id: '35' }, { ...workItem, sequence_id: undefined },
    { ...workItem, project: config.planeProject },
    { ...workItem, project: { ...workItem.project, id: '37b14dc6-ef98-4dfc-a337-000000000002' } },
    { ...workItem, project: { ...workItem.project, identifier: 'vrtx' } },
    { ...workItem, project: { ...workItem.project, identifier: 'VRTX-1' } },
  ]) {
    assert.deepEqual(sign({ statusCode: 200, body }), { items: [], logs: [{ event: 'triagelio_delivery_failed', reason: 'plane_unexpected',
      plane_work_item_id: issueId }] });
  }
});

test('a delivery that still fails is logged without URL, headers or bodies, and its event goes on', () => {
  for (const statusCode of [200, 202]) assert.deepEqual(record({ statusCode, body: '' }), { items: [], logs: [] });
  const leak = { options: { url: env.TRIAGELIO_WEBHOOK_URL, headers: { 'x-openbot-signature': 'sha256=abc' }, data: 'body' },
    error: '{"error":"details"}', message: 'details' };
  for (const [result, line] of [
    [{ error: { ...leak, status: 503, code: 'ERR_BAD_RESPONSE' } }, { reason: 'triagelio_unavailable', http_status: 503, error_code: 'ERR_BAD_RESPONSE' }],
    [{ error: { ...leak, statusCode: 503 } }, { reason: 'triagelio_unavailable', http_status: 503 }],
    [{ error: { ...leak, statusCode: 429 } }, { reason: 'triagelio_unavailable', http_status: 429 }],
    [{ error: { ...leak, code: 'ECONNABORTED' } }, { reason: 'triagelio_unavailable', http_status: null, error_code: 'ECONNABORTED' }],
    [{ error: { ...leak, status: 401 } }, { reason: 'triagelio_rejected', http_status: 401 }],
    [{ error: { ...leak, statusCode: 404, code: 'not a code; drop it' } }, { reason: 'triagelio_rejected', http_status: 404 }],
    [{ statusCode: 201 }, { reason: 'triagelio_rejected', http_status: 201 }],
  ]) {
    const { items, logs } = record(result);
    assert.deepEqual(items, [{ json: { event: expected } }]);
    assert.deepEqual(logs, [{ event: 'triagelio_delivery_failed', ...line, event_id: expected.event_id,
      ...(line.error_code ? { error_code: line.error_code } : {}) }]);
    assert.ok(!JSON.stringify(logs).match(/hooks|sha256|details|body/));
  }
});

test('graph: the branch runs after the answer, below Telegram, and never stops the execution', () => {
  const incoming = (target) => Object.entries(workflow.connections).flatMap(([from, { main }]) => main.flatMap((targets, output) =>
    targets.filter((t) => t.node === target).map(() => `${from}#${output}`))).sort();
  assert.deepEqual(incoming('Build Triagelio event'), ['Respond to Vortex#0', 'V2 response?#1']);
  const chain = ['Build Triagelio event', 'Read Vortex work item', 'Sign Triagelio event', 'Deliver to Triagelio', 'Record Triagelio delivery',
    'Keep trying for a day'];
  chain.slice(1).forEach((name, index) => assert.deepEqual(incoming(name), [`${chain[index]}#0`]));
  assert.equal(workflow.connections['Keep trying for a day'], undefined);
  const { id } = JSON.parse(readFileSync(new URL('../../../workflows/triagelio-delivery.workflow.json', import.meta.url), 'utf8'));
  assert.equal(byName('Keep trying for a day').parameters.workflowId.value, id);
  assert.equal(byName('Keep trying for a day').parameters.options.waitForSubWorkflow, false);
  for (const name of chain) {
    const node = byName(name);
    assert.equal(node.onError, 'continueRegularOutput', name);
    assert.equal(node.disabled, undefined, name);
    // n8n runs sibling branches top to bottom: Telegram first, as before.
    assert.ok(node.position[1] > byName('Build Telegram message').position[1], name);
  }
  // Only the two HTTP calls retry. OpenBot deduplicates the delivery ID, so a retry cannot repeat a run.
  assert.deepEqual(chain.map((name) => [byName(name).retryOnFail, byName(name).maxTries, byName(name).waitBetweenTries]), [
    [false, undefined, undefined], [true, 2, 2000], [false, undefined, undefined], [true, 3, 5000], [false, undefined, undefined],
    [false, undefined, undefined],
  ]);
  for (const name of ['Read Vortex work item', 'Deliver to Triagelio']) {
    const { options } = byName(name).parameters;
    assert.equal(options.redirect.redirect.followRedirects, false, name);
    // A non-2xx must fail the node so that n8n retries it.
    assert.equal(options.response.response.neverError, false, name);
    assert.equal(options.timeout, 5000, name);
  }
  const deliver = byName('Deliver to Triagelio').parameters;
  assert.equal(deliver.contentType, 'raw');
  assert.equal(deliver.rawContentType, 'application/json');
  assert.equal(deliver.body, '={{ $json.body }}');
  assert.equal(deliver.jsonHeaders, '={{ JSON.stringify($json.headers) }}');
  assert.equal(deliver.options.response.response.responseFormat, 'autodetect');
});

test('no routine URL, secret or Plane key in the committed workflow', () => {
  assert.doesNotMatch(raw, /hooks\.example\.invalid|fixture-|whsec_[A-Za-z0-9+/=_-]{8}|plane_api_/);
  assert.equal(config.planeProject, '5f28cbf4-ad80-4914-90f3-ad09b2e21080');
});
