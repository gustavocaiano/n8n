import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const readJson = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const workflows = {
  delivery: readJson('../../../workflows/triagelio-delivery.workflow.json'),
  releases: readJson('../../../workflows/triagelio-releases.workflow.json'),
};
const require = createRequire(import.meta.url);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const node = (workflow, name) => workflows[workflow].nodes.find((entry) => entry.name === name);
const env = {
  TRIAGE_DESTINATION: 'triagelio',
  WEBHOOK_SECRET: 'fixture-gitlab',
  GITLAB_API_TOKEN: 'fixture-read-token',
  TRIAGELIO_WEBHOOK_URL: 'https://hooks.example.invalid/v1/webhooks/fixture-route',
  TRIAGELIO_WEBHOOK_SECRET: 'whsec_fixture-triagelio-0123456789abcdefghij',
};

async function run(workflow, name, input, { references = {}, helpers = {}, overrides = {}, logs = [] } = {}) {
  const execute = new AsyncFunction('$input', '$env', '$', 'require', 'console', node(workflow, name).parameters.jsCode);
  const lookup = (previous) => {
    assert.ok(references[previous] !== undefined, `unexpected reference to ${previous}`);
    return { first: () => ({ json: references[previous] }) };
  };
  const output = await execute.call({ helpers }, { first: () => ({ json: input }) }, { ...env, ...overrides },
    lookup, require, { log: (line) => logs.push(line) });
  return output.map((item) => item.json);
}

const release = {
  object_kind: 'release', action: 'create', tag: 'v3.2.0', description: 'notes that must not go on',
  project: { path_with_namespace: 'novaforensic/abilio' },
};
const verify = async (body, headers = { 'x-gitlab-token': env.WEBHOOK_SECRET }, overrides) =>
  (await run('releases', 'Verify release', { headers, body }, { overrides }))[0];

test('a stable release of the Abílio or the Vortex goes on, with the project and the tag only', async () => {
  assert.deepEqual(await verify(release), { project: 'novaforensic/abilio', app: 'Abílio', version: 'v3.2.0' });
  const vortex = { ...release, project: { path_with_namespace: 'novaforensic/vortex' } };
  assert.deepEqual(await verify(vortex), { project: 'novaforensic/vortex', app: 'Vortex', version: 'v3.2.0' });
});

test('everything else is refused or ignored', async () => {
  assert.deepEqual(await verify(release, {}), { status: 401, result: 'invalid_token' });
  assert.deepEqual(await verify(release, { 'x-gitlab-token': 'other' }), { status: 401, result: 'invalid_token' });
  assert.deepEqual(await verify(release, undefined, { WEBHOOK_SECRET: '' }), { status: 503, result: 'unconfigured' });
  assert.deepEqual(await verify(release, undefined, { GITLAB_API_TOKEN: '' }), { status: 503, result: 'unconfigured' });
  const ignored = { status: 200, result: 'ignored' };
  assert.deepEqual(await verify(release, undefined, { TRIAGE_DESTINATION: 'hermes' }), ignored);
  for (const change of [
    { object_kind: 'tag_push' }, { action: 'update' }, { action: 'delete' }, { tag: 'nightly-55f8ec1f' },
    { tag: 'v3.2.0-rc.1' }, { tag: null }, { project: { path_with_namespace: 'novaforensic/racso' } },
    { project: { path_with_namespace: 'constructor' } }, { project: null },
  ]) assert.deepEqual(await verify({ ...release, ...change }), ignored, JSON.stringify(change));
  assert.deepEqual(await verify(null), ignored);
});

const sha = (letter) => letter.repeat(40);
const tag = (name, letter) => ({ name, commit: { id: sha(letter) } });
const mr = (source_branch, letter, more = {}) => ({ source_branch, merge_commit_sha: sha(letter), ...more });

// history: tag commit → the commits it contains.
function gitlab({ tags, merged, history }) {
  const requests = [];
  return {
    requests,
    helpers: {
      async httpRequest({ method, url, headers }) {
        assert.equal(method, 'GET');
        assert.deepEqual(headers, { 'PRIVATE-TOKEN': env.GITLAB_API_TOKEN });
        const { origin, pathname, searchParams } = new URL(url);
        assert.equal(origin, 'https://gitlab.pdmfc.com');
        assert.ok(pathname.startsWith('/api/v4/projects/novaforensic%2Fabilio/'), pathname);
        requests.push(pathname.split('/').slice(5).join('/'));
        if (pathname.endsWith('/repository/tags')) return tags;
        if (pathname.endsWith('/merge_requests')) {
          const page = Number(searchParams.get('page'));
          return merged.slice((page - 1) * 100, page * 100);
        }
        const [commit, of] = searchParams.getAll('refs[]');
        return { id: history[of]?.includes(commit) ? commit : sha('0') };
      },
    },
  };
}
const verified = { 'Verify release': { project: 'novaforensic/abilio', app: 'Abílio', version: 'v3.2.0' } };
const tags = [tag('v3.10.0', 'e'), tag('v3.2.0', 'c'), tag('v3.1.9', 'b'), tag('nightly-1', 'f'), tag('v3.1.10', 'd')];

test('a ticket is announced only in the first stable version that has its fix', async () => {
  const { helpers } = gitlab({
    tags,
    merged: [
      mr('openbot/tkt-261223-1mzb', '1'), mr('openbot/tkt-261220-aaaa', '2'), mr('openbot/tkt-261224-bbbb', '3'),
      mr('openbot/vrtx-50', '4'), mr('openbot/tkt-261222-cccc-2', '5'), mr('t3/tkt-261221-dddd', '6'),
      mr('openbot/tidy-docs', '7'), mr('openbot/tkt-261219-eeee', '8', { merge_commit_sha: null, squash_commit_sha: sha('8') }),
      mr('openbot/tkt-261218-ffff', '9', { merge_commit_sha: null }),
    ],
    // v3.1.10 is the version before v3.2.0, although it is older than v3.10.0 only by number.
    history: { [sha('c')]: ['1', '2', '4', '5', '6', '7', '8', '9'].map(sha), [sha('d')]: [sha('2')] },
  });
  const events = (await run('releases', 'Find published fixes', {}, { references: verified, helpers })).map((x) => x.event);
  assert.deepEqual(events.map((event) => event.ticket_reference),
    ['TKT-261223-1MZB', 'VRTX-50', 'TKT-261222-CCCC', 'TKT-261219-EEEE']);
  assert.deepEqual(events[0], {
    event_type: 'ticket.fix.published',
    event_id: 'ticket.fix.published:TKT-261223-1MZB:v3.2.0',
    ticket_reference: 'TKT-261223-1MZB',
    app: 'Abílio',
    confirmed_version: 'v3.2.0',
  });
});

test('it reads every page, and a release with no ticket fixes says nothing', async () => {
  const others = Array.from({ length: 100 }, () => mr('t3/something', '6'));
  const paged = gitlab({ tags, merged: [...others, mr('openbot/tkt-261223-1mzb', '1')], history: { [sha('c')]: [sha('1')] } });
  const found = await run('releases', 'Find published fixes', {}, { references: verified, helpers: paged.helpers });
  assert.equal(found.length, 1);
  assert.equal(paged.requests.filter((path) => path === 'merge_requests').length, 2);
  const none = gitlab({ tags, merged: others.slice(0, 3), history: {} });
  assert.deepEqual(await run('releases', 'Find published fixes', {}, { references: verified, helpers: none.helpers }), []);
  assert.equal(none.requests.filter((path) => path.endsWith('merge_base')).length, 0);
});

test('a release without its tag fails, so the node tries again', async () => {
  const { helpers } = gitlab({ tags: [tag('v3.1.9', 'b')], merged: [], history: {} });
  await assert.rejects(run('releases', 'Find published fixes', {}, { references: verified, helpers }), /was not found/);
});

const event = {
  event_type: 'vortex.request.created', event_id: 'vortex.request.created:VRTX-50', ticket_reference: 'VRTX-50',
  plane_work_item_id: '00000000-0000-4000-8000-000000000001',
};

test('the delivery signs the OpenBot format', async () => {
  const [signed] = await run('delivery', 'Sign event', { event });
  assert.equal(signed.attempt, 1);
  assert.equal(signed.url, env.TRIAGELIO_WEBHOOK_URL);
  assert.equal(signed.body, JSON.stringify({ type: event.event_type, data: event }));
  const { 'X-OpenBot-Timestamp': timestamp, 'X-OpenBot-Delivery-Id': id, 'X-OpenBot-Signature': signature } = signed.headers;
  assert.equal(id, event.event_id);
  assert.ok(Math.abs(Number(timestamp) - Date.now() / 1000) < 3);
  assert.equal(signature, `sha256=${createHmac('sha256', env.TRIAGELIO_WEBHOOK_SECRET)
    .update(`${timestamp}.${id}.${signed.body}`).digest('hex')}`);
});

test('the delivery takes only the events that nobody else repeats', async () => {
  for (const change of [{ event_type: 'abilio.ticket.created' }, { event_id: 'with space' }, { event_id: undefined }]) {
    await assert.rejects(run('delivery', 'Sign event', { event: { ...event, ...change } }), /not one of those/);
  }
  await assert.rejects(run('delivery', 'Sign event', { event }, { overrides: { TRIAGELIO_WEBHOOK_SECRET: 'whsec_short' } }),
    /missing or invalid/);
});

test('a failed delivery is tried again for a day and logs two lines at most', async () => {
  const answer = (input, attempt, logs) => run('delivery', 'Read answer', input,
    { references: { 'Sign event': { event, attempt } }, logs });
  assert.deepEqual(await answer({ statusCode: 202 }, 1), []);
  assert.deepEqual(await answer({ statusCode: 200 }, 3), []);
  const logs = [];
  for (const input of [{ statusCode: 503 }, { statusCode: 401 }, { error: { code: 'ECONNABORTED' } }]) {
    assert.deepEqual(await answer(input, 1, logs), [{ event, attempt: 2 }]);
  }
  assert.deepEqual(await answer({ statusCode: 503 }, 2, logs), [{ event, attempt: 3 }]);
  assert.deepEqual(await answer({ statusCode: 503 }, 144, logs), []);
  assert.deepEqual(logs.map((line) => JSON.parse(line)), [
    { event: 'triagelio_delivery_delayed', event_id: event.event_id, http_status: 503 },
    { event: 'triagelio_delivery_delayed', event_id: event.event_id, http_status: 401 },
    { event: 'triagelio_delivery_delayed', event_id: event.event_id, http_status: null },
    { event: 'triagelio_delivery_failed', event_id: event.event_id, http_status: 503 },
  ]);
});

test('no workflow keeps executions, and the release workflow answers GitLab before it waits', () => {
  for (const { settings, active } of Object.values(workflows)) {
    assert.equal(active, false);
    assert.equal(settings.saveDataErrorExecution, 'none');
    assert.equal(settings.saveDataSuccessExecution, 'none');
  }
  const { connections } = workflows.releases;
  assert.equal(connections['New stable version?'].main[0][0].node, 'Accept');
  assert.equal(connections.Accept.main[0][0].node, 'Wait 30 minutes');
  assert.equal(node('releases', 'Tell the Triagelio').parameters.workflowId.value, workflows.delivery.id);
  assert.equal(node('releases', 'Tell the Triagelio').parameters.options.waitForSubWorkflow, false);
});
