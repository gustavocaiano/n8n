// Only DEV-NN is a reference. Agents sign merge requests with their model
// ("GPT-6"), and texts mention "UTF-8" or an advisory: looking those up in
// Plane gives 404, which used to stop the batch and lose the real reference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { jsCodeOf, loadBackstop, loadCandidate, nodeRef, runCodeNode } from './helpers.mjs';

const states = {
  backlog: 's-backlog', todo: 's-todo', inProgress: 's-progress', inReview: 's-review', done: 's-done', cancelled: 's-cancelled',
};
const env = { PLANE_PROJECT_DEV: JSON.stringify({ uuid: 'p-dev', states }) };
const realtime = loadCandidate();
const backstop = loadBackstop();
const texts = 'Traduz o estado. Lê o ficheiro em UTF-8, sem o SHA-256 (GHSA-1234, PT-006194, VRTX-12).';

function mergedMr(description, message) {
  const payload = {
    project: { id: 7, default_branch: 'dev' },
    user: {},
    object_attributes: { action: 'merge', iid: 474, target_branch: 'dev', description },
  };
  const refs = {
    'MR Action?': nodeRef([{ json: payload }]),
    'Get MR Commits': nodeRef([{ json: [{ message }] }]),
  };
  const items = runCodeNode(jsCodeOf(realtime, 'Normalize MR (with commits)'), { items: [{ json: { message: '' } }], env, nodeRefs: refs });
  return runCodeNode(jsCodeOf(realtime, 'Reducer'), { items, env });
}

test('realtime: a merged MR closes its DEV item, whatever else its text mentions', () => {
  const out = mergedMr(`${texts}\n\nGPT-6 Sol · Codex no T3 Code`, 'fix: Traduzir o estado\n\ncloses DEV-470');
  assert.deepEqual(out.map(({ json }) => [json.issueKey, json.targetStateUuid]), [['DEV-470', states.done]]);
});

test('realtime: a text without a DEV reference looks up nothing', () => {
  assert.equal(mergedMr(texts, 'fix: Ler o ficheiro em UTF-8').length, 0);
});

test('backstop: only the DEV references of a commit reach Plane', () => {
  const decision = (issueKey, action) => ({ json: { issueKey, action, commitSha: 'a'.repeat(40), source: 'push' } });
  const out = runCodeNode(jsCodeOf(backstop, 'Reducer'), {
    items: [decision('UTF-8', 'mention'), decision('DEV-470', 'close'), decision('VRTX-12', 'mention')], env,
  });
  assert.deepEqual(out.map(({ json }) => [json.issueKey, json.targetStateUuid]), [['DEV-470', states.done]]);
});
