// GitLab calls this when a release is created in the Abílio or the Vortex project.
// Only the project and the tag go on: the release notes never leave this node.
const { createHash, timingSafeEqual } = require('crypto');
const reply = (status, result) => ({ status, result });
// GitLab project → the name of the application in the event.
const apps = { 'novaforensic/abilio': 'Abílio', 'novaforensic/vortex': 'Vortex' };
const stable = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$/;
const digest = (value) => createHash('sha256').update(value, 'utf8').digest();

function receive() {
  const { headers, body } = $input.first().json;
  // The same secret as the GitLab ↔ Plane bridge: one secret for every GitLab webhook.
  const secret = $env.WEBHOOK_SECRET;
  if (!secret || !$env.GITLAB_API_TOKEN) return reply(503, 'unconfigured');
  const token = headers?.['x-gitlab-token'];
  if (typeof token !== 'string' || !timingSafeEqual(digest(token), digest(secret))) return reply(401, 'invalid_token');
  if (String($env.TRIAGE_DESTINATION ?? '').trim().toLowerCase() !== 'triagelio') return reply(200, 'ignored');

  const project = body?.project?.path_with_namespace;
  if (body?.object_kind !== 'release' || body.action !== 'create' || typeof project !== 'string' ||
      !Object.hasOwn(apps, project) || typeof body.tag !== 'string' || !stable.test(body.tag)) {
    return reply(200, 'ignored');
  }
  return { project, app: apps[project], version: body.tag };
}

return [{ json: receive() }];
