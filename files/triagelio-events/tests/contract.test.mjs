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
  (await run('releases', 'Verify event', { headers, body }, { overrides }))[0];

test('a stable release of the Abílio or the Vortex goes on, with the project and the tag only', async () => {
  assert.deepEqual(await verify(release), { project: 'novaforensic/abilio', app: 'Abílio', version: 'v3.2.0' });
  const vortex = { ...release, project: { path_with_namespace: 'novaforensic/vortex' } };
  assert.deepEqual(await verify(vortex), { project: 'novaforensic/vortex', app: 'Vortex', version: 'v3.2.0' });
});

const merge = {
  object_kind: 'merge_request',
  project: { path_with_namespace: 'novaforensic/abilio', default_branch: 'dev' },
  object_attributes: {
    action: 'merge', iid: 474, source_branch: 'openbot/tkt-261223-1mzb', target_branch: 'dev',
    title: 'title that must not go on', description: 'text that must not go on',
  },
};
const changed = (attributes, project) => ({
  ...merge,
  project: { ...merge.project, ...project },
  object_attributes: { ...merge.object_attributes, ...attributes },
});

test('a fix that enters the default branch goes on with its reference only', async () => {
  assert.deepEqual(await verify(merge), {
    event: {
      event_type: 'ticket.fix.merged',
      event_id: 'ticket.fix.merged:TKT-261223-1MZB:474',
      ticket_reference: 'TKT-261223-1MZB',
      app: 'Abílio',
    },
  });
  // A second attempt has another merge request, so another event.
  const second = await verify(changed({ iid: 480, source_branch: 'openbot/tkt-261223-1mzb-2' }));
  assert.equal(second.event.event_id, 'ticket.fix.merged:TKT-261223-1MZB:480');
  const vortex = { path_with_namespace: 'novaforensic/vortex', default_branch: 'nightly' };
  const { event } = await verify(changed({ iid: 9, source_branch: 'openbot/vrtx-50', target_branch: 'nightly' }, vortex));
  assert.deepEqual([event.ticket_reference, event.app], ['VRTX-50', 'Vortex']);
});

test('other changes to a merge request are ignored', async () => {
  const ignored = { status: 200, result: 'ignored' };
  for (const body of [
    changed({ action: 'open' }), changed({ action: 'update' }), changed({ action: 'close' }), changed({ iid: null }),
    changed({ target_branch: 'main' }), changed({ source_branch: 'dev', target_branch: 'main' }),
    changed({ source_branch: 'openbot/tidy-docs' }), changed({ source_branch: 't3/tkt-261223-1mzb' }),
    changed({ source_branch: null }), changed({}, { path_with_namespace: 'novaforensic/racso' }),
    { ...merge, object_attributes: null }, { ...merge, object_kind: 'note' },
  ]) assert.deepEqual(await verify(body), ignored, JSON.stringify(body.object_attributes));
  assert.deepEqual(await verify(merge, {}), { status: 401, result: 'invalid_token' });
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

// The server's answer: when the running image was built. The tag: when its commit was made.
function server({ built, committed = '2026-12-23T14:30:04.000+00:00' }) {
  const requests = [];
  return {
    requests,
    helpers: {
      async httpRequest({ url, headers, returnFullResponse }) {
        requests.push(url);
        if (url === 'https://ab.sv.nforensic.com/build/manifest.json') {
          assert.equal(headers, undefined, 'the GitLab token stays out of this request');
          assert.equal(returnFullResponse, true);
          if (built === 'down') throw new Error('502');
          return { headers: { 'last-modified': built }, body: {} };
        }
        assert.equal(url, 'https://gitlab.pdmfc.com/api/v4/projects/novaforensic%2Fabilio/repository/tags/v3.2.0');
        assert.deepEqual(headers, { 'PRIVATE-TOKEN': env.GITLAB_API_TOKEN });
        if (committed === 'down') throw new Error('503');
        return { name: 'v3.2.0', commit: { committed_date: committed } };
      },
    },
  };
}
const ask = (state, input = {}, { project = 'novaforensic/abilio', logs } = {}) =>
  run('releases', 'Ask for the running version', input,
    { references: { 'Verify event': { project, app: 'any', version: 'v3.2.0' } }, helpers: server(state).helpers, logs });

test('a version of the Abílio is in use when the running image was built after its commit', async () => {
  // The real dates of v3.2.0, then an image from the day before.
  assert.deepEqual(await ask({ built: 'Wed, 23 Dec 2026 14:30:48 GMT' }), [{ running: true, turn: 1 }]);
  assert.deepEqual(await ask({ built: 'Tue, 22 Dec 2026 16:01:20 GMT' }), [{ running: false, turn: 1 }]);
  // The commit date can come in another time zone.
  assert.deepEqual(await ask({ built: 'Wed, 23 Dec 2026 14:30:48 GMT', committed: '2026-12-23T15:30:49.000+01:00' }),
    [{ running: false, turn: 1 }]);
});

test('without an answer it asks again, for a day, and then says so once', async () => {
  const logs = [];
  for (const state of [{ built: 'down' }, { built: undefined }, { built: 'Wed, 23 Dec 2026 14:30:48 GMT', committed: 'down' }]) {
    assert.deepEqual(await ask(state, { turn: 5 }, { logs }), [{ running: false, turn: 6 }]);
  }
  assert.deepEqual(await ask({ built: 'down' }, { turn: 142 }, { logs }), [{ running: false, turn: 143 }]);
  assert.deepEqual(logs, []);
  assert.deepEqual(await ask({ built: 'down' }, { turn: 143 }, { logs }), []);
  assert.deepEqual(logs.map((line) => JSON.parse(line)),
    [{ event: 'triagelio_release_not_running', project: 'novaforensic/abilio', version: 'v3.2.0' }]);
  // The last turn still counts.
  assert.deepEqual(await ask({ built: 'Wed, 23 Dec 2026 14:30:48 GMT' }, { turn: 143 }), [{ running: true, turn: 144 }]);
});

test('a version of the Vortex waits half an hour and asks nobody', async () => {
  const { helpers, requests } = server({ built: 'down' });
  const turns = [];
  for (const input of [{}, { turn: 1 }, { turn: 2 }]) {
    turns.push(...await run('releases', 'Ask for the running version', input,
      { references: { 'Verify event': { project: 'novaforensic/vortex', app: 'Vortex', version: 'v3.2.0' } }, helpers }));
  }
  assert.deepEqual(turns, [{ running: false, turn: 1 }, { running: false, turn: 2 }, { running: true, turn: 3 }]);
  assert.deepEqual(requests, []);
});

const sha = (letter) => letter.repeat(40);
const tag = (name, letter) => ({ name, commit: { id: sha(letter) } });
const mr = (source_branch, letter, more = {}) => ({
  source_branch, state: 'merged', merge_commit_sha: sha(letter), merged_at: `2026-12-2${letter}T10:00:00.000Z`, ...more,
});

// history: tag commit → the commits it contains.
function gitlab({ tags, mrs, history }) {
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
          return mrs.slice((page - 1) * 100, page * 100);
        }
        const [commit, of] = searchParams.getAll('refs[]');
        return { id: history[of]?.includes(commit) ? commit : sha('0') };
      },
    },
  };
}
const verified = { 'Verify event': { project: 'novaforensic/abilio', app: 'Abílio', version: 'v3.2.0' } };
const tags = [tag('v3.10.0', 'e'), tag('v3.2.0', 'c'), tag('v3.1.9', 'b'), tag('nightly-1', 'f'), tag('v3.1.10', 'd')];

test('a ticket is announced only in the first stable version that has its fix', async () => {
  const { helpers } = gitlab({
    tags,
    mrs: [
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
    fix_merged_at: '2026-12-21T10:00:00.000Z',
    other_fixes_pending: false,
  });
});

test('it says when the same ticket has another fix that is not in this version', async () => {
  const { helpers } = gitlab({
    tags,
    mrs: [
      mr('openbot/tkt-261223-aaaa', '1'), mr('openbot/tkt-261223-aaaa-2', '2'),
      mr('openbot/tkt-261223-bbbb', '3'), mr('openbot/tkt-261223-bbbb-2', '4', { state: 'opened', merge_commit_sha: null }),
      mr('openbot/tkt-261223-cccc', '5'), mr('openbot/tkt-261223-cccc-2', '6', { state: 'closed', merge_commit_sha: null }),
      mr('openbot/tkt-261223-dddd', '7'), mr('openbot/tkt-261223-dddd-2', '8'),
      // Only another fix still to come out: nothing to say in this version.
      mr('openbot/tkt-261223-eeee', '9', { state: 'opened', merge_commit_sha: null }),
    ],
    history: { [sha('c')]: ['1', '3', '5', '7', '8'].map(sha) },
  });
  const found = await run('releases', 'Find published fixes', {}, { references: verified, helpers });
  assert.deepEqual(found.map(({ event }) => [event.ticket_reference, event.other_fixes_pending]), [
    ['TKT-261223-AAAA', true], ['TKT-261223-BBBB', true], ['TKT-261223-CCCC', false], ['TKT-261223-DDDD', false],
  ]);
  // Two fixes in the same version: the time of the last one.
  assert.equal(found[3].event.fix_merged_at, '2026-12-28T10:00:00.000Z');
});

test('it reads every page, and a release with no ticket fixes says nothing', async () => {
  const others = Array.from({ length: 100 }, () => mr('t3/something', '6'));
  const paged = gitlab({ tags, mrs: [...others, mr('openbot/tkt-261223-1mzb', '1')], history: { [sha('c')]: [sha('1')] } });
  const found = await run('releases', 'Find published fixes', {}, { references: verified, helpers: paged.helpers });
  assert.equal(found.length, 1);
  assert.equal(paged.requests.filter((path) => path === 'merge_requests').length, 2);
  const none = gitlab({ tags, mrs: others.slice(0, 3), history: {} });
  assert.deepEqual(await run('releases', 'Find published fixes', {}, { references: verified, helpers: none.helpers }), []);
  assert.equal(none.requests.filter((path) => path.endsWith('merge_base')).length, 0);
});

test('a release without its tag fails, so the node tries again', async () => {
  const { helpers } = gitlab({ tags: [tag('v3.1.9', 'b')], mrs: [], history: {} });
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
  for (const event_type of ['ticket.fix.merged', 'ticket.fix.published']) {
    assert.equal((await run('delivery', 'Sign event', { event: { ...event, event_type } })).length, 1);
  }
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
  assert.equal(connections['Fix or stable version?'].main[0][0].node, 'Accept');
  assert.equal(connections.Accept.main[0][0].node, 'Merged fix?');
  // A merged fix is told at once. A version waits until it is running.
  assert.deepEqual(connections['Merged fix?'].main.map(([next]) => next.node), ['Tell the Triagelio', 'Wait 10 minutes']);
  assert.equal(connections['Wait 10 minutes'].main[0][0].node, 'Ask for the running version');
  assert.equal(connections['Ask for the running version'].main[0][0].node, 'Version running?');
  assert.deepEqual(connections['Version running?'].main.map(([next]) => next.node), ['Find published fixes', 'Wait 10 minutes']);
  assert.equal(node('releases', 'Tell the Triagelio').parameters.workflowId.value, workflows.delivery.id);
  assert.equal(node('releases', 'Tell the Triagelio').parameters.options.waitForSubWorkflow, false);
});
