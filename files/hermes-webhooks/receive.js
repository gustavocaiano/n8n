const { createHmac, timingSafeEqual } = require('crypto');
const reply = (status, result) => ({ status, result });
const uuid = (value) => typeof value === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const integrationMarker = (value) => value != null && value !== '';
const maxBodyBytes = 1024 * 1024;
const ticketCreated = 'abilio.ticket.created';
const requesterReplied = 'abilio.ticket.requester_replied';
const ticketReference = /^TKT-[A-Z0-9][A-Z0-9-]{0,59}$/;
// Abílio message IDs are positive decimals without leading zeros.
const messageId = /^[1-9][0-9]{0,18}$/;
const commentCreated = 'workitem.comment.created';
// Both names work: the Triagelio took over the commands of the Hermes.
const closeCommand = /^@(?:hermes|triagelio) fecha no Abílio(?: — disponível na (?<version>v?[0-9]{1,4}(?:\.[0-9]{1,4}){0,2}))?$/u;
// One paragraph that a specialist writes, for the Triagelio to ask the requester.
const questionCommand = /^@triagelio pergunta ao requerente: (?<question>\S.{3,498}\S)$/u;

// @plane-only
function receiveStateTransition(event) {
  const ignore = (reason) => ({ ...reply(200, 'ignored'), reason });
  const closingStates = ($env.HERMES_BRIDGE_PLANE_CLOSING_STATE_IDS ?? '').trim();
  if (!closingStates) return ignore('state_transition_disabled');
  const closingIds = closingStates.split(',').map((id) => id.trim());
  if (!closingIds.every(uuid)) return ignore('state_transition_unconfigured');

  const {
    id: issueId, state_id: stateId, updated_by_id: actorId, completed_at: completedAt, updated_at: updatedAt,
  } = event.data ?? {};
  const previousStateId = event.previous_attributes?.state_id;
  if (event.version !== 'v2' || event.entity_type !== 'issue' || !uuid(event.event_id) ||
      !uuid(event.workspace_id) || !uuid(issueId) || event.entity_id !== issueId ||
      !uuid(stateId) || !uuid(previousStateId) || previousStateId === stateId) {
    return ignore('state_transition_not_proven');
  }
  if (!closingIds.includes(stateId)) return ignore('state_not_allowed');
  // In Plane 3.3.3, state-only transfers omit the completion diff. Governance
  // fallback stamps both timestamps with the same value and preserves the previous updater.
  if (!uuid(actorId) || !Object.hasOwn(event.previous_attributes, 'completed_at') ||
      typeof completedAt !== 'string' || !Number.isFinite(Date.parse(completedAt)) ||
      typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)) || updatedAt === completedAt) {
    return ignore('state_actor_not_proven');
  }

  const projectId = $env.HERMES_BRIDGE_PLANE_PROJECT_ID;
  const operators = ($env.HERMES_BRIDGE_PLANE_OPERATOR_IDS ?? '').split(',').map((id) => id.trim());
  if (!uuid(projectId) || !operators.every(uuid)) return reply(503, 'bridge_unconfigured');
  if (!operators.includes(actorId)) return ignore('state_actor_not_allowed');
  if (event.data.project_id !== projectId || event.data.workspace_id !== event.workspace_id ||
      event.data.external_source !== 'abilio') return ignore('state_issue_out_of_scope');

  const planeUrl = $env.HERMES_BRIDGE_PLANE_URL;
  const workspace = $env.HERMES_BRIDGE_PLANE_WORKSPACE;
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(planeUrl ?? '') ||
      !/^[a-z0-9_-]+$/i.test(workspace ?? '') || !$env.HERMES_BRIDGE_PLANE_API_KEY) {
    return reply(503, 'bridge_unconfigured');
  }
  const issueUrl = `${planeUrl.replace(/\/$/, '')}/api/v1/workspaces/${workspace}/projects/${projectId}/work-items/${issueId}/`;
  return {
    issueUrl: `${issueUrl}?expand=state`,
    issueId,
    projectId,
    workspaceId: event.workspace_id,
    stateId,
    completedAt,
    stateEventId: event.event_id,
  };
}

// @end-plane-only
async function receive() {
  const abilio = source === 'abilio';
  const secret = abilio ? $env.HERMES_BRIDGE_ABILIO_WEBHOOK_SECRET : $env.HERMES_BRIDGE_PLANE_WEBHOOK_SECRET;
  if (!secret) return reply(503, 'bridge_unconfigured');

  const input = $input.first();
  const headers = input.json.headers ?? {};
  const signature = headers[abilio ? 'x-abilio-ticket-signature' : 'x-plane-signature'];
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) {
    return reply(401, 'invalid_signature');
  }
  const binary = input.binary?.data;
  if (!binary) return reply(400, 'missing_body');
  if (!Number.isSafeInteger(binary.bytes) || binary.bytes < 1 || binary.bytes > maxBodyBytes) {
    return reply(413, 'body_too_large');
  }

  // The Webhook node streams the body as binary before n8n's JSON parser runs.
  const raw = await this.helpers.getBinaryDataBuffer(0, 'data');
  if (raw.length > maxBodyBytes) return reply(413, 'body_too_large');
  const expected = createHmac('sha256', secret).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    return reply(401, 'invalid_signature');
  }
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type'] ?? '') ||
      (headers['content-encoding'] && headers['content-encoding'] !== 'identity')) {
    return reply(415, 'unsupported_media_type');
  }

  let event;
  try {
    const text = raw.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(raw)) return reply(400, 'invalid_json');
    event = JSON.parse(text);
  } catch {
    return reply(400, 'invalid_json');
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return reply(400, 'invalid_json');

  if (abilio) {
    const { event_type: type, event_id, ticket_reference } = event;
    const key = `${type}:${ticket_reference}`;
    if (typeof ticket_reference !== 'string' || !ticketReference.test(ticket_reference) ||
        typeof event_id !== 'string' || !(
          (type === ticketCreated && event_id === key) ||
          (type === requesterReplied && event_id.startsWith(`${key}:`) &&
            messageId.test(event_id.slice(key.length + 1))))) {
      return reply(422, 'invalid_event');
    }
    return { event: { event_type: type, event_id, ticket_reference } };
  }

  // @plane-only
  if (event.event === 'workitem.updated') return receiveStateTransition(event);

  // @end-plane-only
  const ignored = reply(200, 'ignored');
  if (event.version !== 'v2' || event.event !== commentCreated ||
      event.entity_type !== 'issue' || !uuid(event.event_id) || !uuid(event.workspace_id)) {
    return ignored;
  }
  const { id: issueId, project_id: eventProjectId, comment } = event.data ?? {};
  if (!uuid(issueId) || event.entity_id !== issueId || comment?.issue_id !== issueId ||
      !uuid(comment.id) || !uuid(comment.actor_id) || comment.edited_at != null ||
      integrationMarker(comment.external_source) || integrationMarker(comment.external_id)) {
    return ignored;
  }
  const text = comment.comment_stripped;
  const command = typeof text === 'string' && (closeCommand.exec(text) ?? questionCommand.exec(text));
  if (!command) return ignored;

  const projectId = $env.HERMES_BRIDGE_PLANE_PROJECT_ID;
  const operators = ($env.HERMES_BRIDGE_PLANE_OPERATOR_IDS ?? '').split(',').map((id) => id.trim());
  if (!uuid(projectId) || !operators.every(uuid)) return reply(503, 'bridge_unconfigured');
  if (!operators.includes(comment.actor_id) ||
      (eventProjectId !== undefined && eventProjectId !== projectId)) return ignored;

  const planeUrl = $env.HERMES_BRIDGE_PLANE_URL;
  const workspace = $env.HERMES_BRIDGE_PLANE_WORKSPACE;
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(planeUrl ?? '') ||
      !/^[a-z0-9_-]+$/i.test(workspace ?? '') || !$env.HERMES_BRIDGE_PLANE_API_KEY) {
    return reply(503, 'bridge_unconfigured');
  }
  const issueUrl = `${planeUrl.replace(/\/$/, '')}/api/v1/workspaces/${workspace}/projects/${projectId}/work-items/${issueId}/`;
  return {
    issueUrl,
    issueId,
    projectId,
    workspaceId: event.workspace_id,
    commentId: comment.id,
    actorId: comment.actor_id,
    confirmedVersion: command.groups.version,
    question: command.groups.question,
  };
}

return [{ json: await receive.call(this) }];
