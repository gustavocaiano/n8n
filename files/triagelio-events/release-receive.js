// GitLab calls this when a release is created or a merge request changes in the Abílio or the
// Vortex project. Only references go on: titles, descriptions and notes never leave this node.
const { createHash, timingSafeEqual } = require('crypto');
const reply = (status, result) => ({ status, result });
// GitLab project → the name of the application in the event.
const apps = { 'novaforensic/abilio': 'Abílio', 'novaforensic/vortex': 'Vortex' };
const stable = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$/;
// The specialists open their threads in openbot/<reference>. A second attempt can add a suffix.
const branch = /^openbot\/(tkt-[0-9]{6}-[a-z0-9]{4}|vrtx-[1-9][0-9]*)(?:-[a-z0-9-]+)?$/;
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
  if (typeof project !== 'string' || !Object.hasOwn(apps, project)) return reply(200, 'ignored');
  const app = apps[project];
  if (body.object_kind === 'release' && body.action === 'create' && typeof body.tag === 'string' && stable.test(body.tag)) {
    return { project, app, version: body.tag };
  }
  // A fix is ready when its branch enters the default branch: dev in the Abílio, nightly in the Vortex.
  const mr = body.object_kind === 'merge_request' ? body.object_attributes : undefined;
  const reference = branch.exec(mr?.source_branch)?.[1].toUpperCase();
  if (reference && mr.action === 'merge' && mr.target_branch === body.project.default_branch && Number.isInteger(mr.iid)) {
    const eventType = 'ticket.fix.merged';
    return {
      event: { event_type: eventType, event_id: `${eventType}:${reference}:${mr.iid}`, ticket_reference: reference, app },
    };
  }
  return reply(200, 'ignored');
}

return [{ json: receive() }];
