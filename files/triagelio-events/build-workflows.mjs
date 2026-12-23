import { readFileSync, writeFileSync } from 'node:fs';

const code = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
// Fixed IDs: the release and Vortex workflows call the delivery workflow by its ID.
export const ids = { delivery: 'TriagelioDeliveryV1', releases: 'TriagelioReleasesV1' };

function workflow(key, name, parts) {
  const nodes = [];
  const connections = {};
  const add = (label, type, typeVersion, parameters, position, extra = {}) => {
    const id = `triagelio-${key}-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    nodes.push({ id, name: label, type: `n8n-nodes-base.${type}`, typeVersion, position, parameters, ...extra });
  };
  const edge = (from, to, output = 0) => {
    const { main } = connections[from] ??= { main: [] };
    while (main.length <= output) main.push([]);
    main[output].push({ node: to, type: 'main', index: 0 });
  };
  const js = (label, file, position) => add(label, 'code', 2, { jsCode: code(file) }, position);
  parts({ add, edge, js });
  return {
    id: ids[key],
    name,
    nodes,
    connections,
    active: false,
    settings: {
      executionOrder: 'v1',
      callerPolicy: 'workflowsFromSameOwner',
      saveDataErrorExecution: 'none',
      saveDataSuccessExecution: 'none',
      saveManualExecutions: false,
      saveExecutionProgress: false,
    },
  };
}

const delivery = workflow('delivery', 'Triagelio event delivery (retries for a day)', ({ add, edge, js }) => {
  add('When called', 'executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' }, [0, 0]);
  js('Sign event', 'delivery-sign.js', [220, 0]);
  add('Deliver to Triagelio', 'httpRequest', 4.2, {
    method: 'POST',
    url: '={{ $json.url }}',
    sendHeaders: true,
    specifyHeaders: 'json',
    jsonHeaders: '={{ JSON.stringify($json.headers) }}',
    sendBody: true,
    contentType: 'raw',
    rawContentType: 'application/json',
    body: '={{ $json.body }}',
    options: {
      timeout: 10000,
      redirect: { redirect: { followRedirects: false } },
      response: { response: { fullResponse: true, neverError: true, responseFormat: 'autodetect' } },
    },
  }, [440, 0], { retryOnFail: false, onError: 'continueRegularOutput' });
  js('Read answer', 'delivery-result.js', [660, 0]);
  add('Wait 10 minutes', 'wait', 1.1, { amount: 10, unit: 'minutes' }, [880, 0],
    { webhookId: 'triagelio-delivery-wait' });
  edge('When called', 'Sign event');
  edge('Sign event', 'Deliver to Triagelio');
  edge('Deliver to Triagelio', 'Read answer');
  edge('Read answer', 'Wait 10 minutes');
  edge('Wait 10 minutes', 'Sign event');
});

const releases = workflow('releases', 'GitLab release → fixed tickets → Triagelio', ({ add, edge, js }) => {
  const respond = (label, status, body, position) => add(label, 'respondToWebhook', 1.5, {
    respondWith: 'json',
    responseBody: body,
    options: { responseCode: status, responseHeaders: { entries: [{ name: 'Cache-Control', value: 'no-store' }] } },
  }, position);
  add('Webhook', 'webhook', 2, {
    httpMethod: 'POST',
    path: 'tickets/gitlab-release',
    authentication: 'none',
    responseMode: 'responseNode',
    options: {},
  }, [0, 0], { webhookId: 'triagelio-releases-webhook' });
  js('Verify release', 'release-receive.js', [220, 0]);
  add('New stable version?', 'if', 2.2, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [{
        id: 'continue',
        leftValue: '={{ $json.status === undefined }}',
        rightValue: '',
        operator: { type: 'boolean', operation: 'true', singleValue: true },
      }],
      combinator: 'and',
    },
    options: {},
  }, [440, 0]);
  respond('Accept', 202, '={{ JSON.stringify({ status: "accepted" }) }}', [660, 0]);
  respond('Refuse or ignore', '={{ $json.status }}', '={{ JSON.stringify({ status: $json.result }) }}', [660, 220]);
  // The Abílio server looks for new images every 5 minutes: by then the version is running.
  add('Wait 30 minutes', 'wait', 1.1, { amount: 30, unit: 'minutes' }, [880, 0],
    { webhookId: 'triagelio-releases-wait' });
  add('Find published fixes', 'code', 2, { jsCode: code('release-fixes.js') }, [1100, 0],
    { retryOnFail: true, maxTries: 5, waitBetweenTries: 5000 });
  add('Tell the Triagelio', 'executeWorkflow', 1.2, {
    workflowId: { __rl: true, mode: 'id', value: ids.delivery },
    mode: 'each',
    options: { waitForSubWorkflow: false },
  }, [1320, 0]);
  edge('Webhook', 'Verify release');
  edge('Verify release', 'New stable version?');
  edge('New stable version?', 'Accept');
  edge('New stable version?', 'Refuse or ignore', 1);
  edge('Accept', 'Wait 30 minutes');
  edge('Wait 30 minutes', 'Find published fixes');
  edge('Find published fixes', 'Tell the Triagelio');
});

for (const [name, value] of [['triagelio-delivery', delivery], ['triagelio-releases', releases]]) {
  const target = new URL(`../../workflows/${name}.workflow.json`, import.meta.url);
  const generated = JSON.stringify(value, null, 2) + '\n';
  if (!process.argv.includes('--check')) {
    writeFileSync(target, generated);
  } else if (readFileSync(target, 'utf8') !== generated) {
    console.error(`${target.pathname} is stale. Run files/triagelio-events/build-workflows.mjs.`);
    process.exitCode = 1;
  }
}
