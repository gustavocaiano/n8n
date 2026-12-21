const { createHmac } = require('crypto');
const input = $input.first().json;
const reply = (status, result) => ({ status, result });
const closeRequested = 'plane.abilio.close_requested';
const requesterReplied = 'abilio.ticket.requester_replied';
// The Abílio synchronizer stores the database ID in external_id and prefixes
// the title with ticket_uid. The exact fallback title is "Ticket #<ticket_uid>".
const abilioTitle = /^(?:(TKT-[A-Z0-9][A-Z0-9-]{0,59}): |Ticket #(TKT-[A-Z0-9][A-Z0-9-]{0,59})$)/;
// OpenBot routine URL (hooks.openbot.run or an own domain) and its whsec_ signing secret.
const openBotUrl = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/[A-Za-z0-9._~\/-]+$/i;
const openBotSecret = /^whsec_[A-Za-z0-9+\/=_-]{32,}$/;
const hmac = (secret, text) => createHmac('sha256', secret).update(text, 'utf8').digest('hex');

// @plane-only
function completionKey(value) {
  if (typeof value !== 'string') return null;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return null;
  // Normalize the timezone while keeping the precision shared by PostgreSQL and DRF.
  const fraction = value.match(/\.(\d{1,6})(?:Z|[+-]\d{2}:\d{2})$/)?.[1] ?? '';
  return `${millis}:${fraction.padEnd(6, '0')}`;
}

// @end-plane-only
function readEvent() {
  if (source !== 'plane') return { event: input.event };
  const { statusCode, body: issue } = input;
  if (statusCode === 404) return reply(200, 'ignored');
  if (statusCode !== 200 || !issue || !Object.hasOwn(issue, 'external_source')) {
    return reply(502, 'plane_unavailable');
  }

  const candidate = $('Verify and filter').first().json;
  const reference = typeof issue.name === 'string' && abilioTitle.exec(issue.name);
  if (issue.id !== candidate.issueId || issue.project !== candidate.projectId ||
      issue.workspace !== candidate.workspaceId || issue.external_source !== 'abilio' || !reference) {
    return reply(200, 'ignored');
  }
  // @plane-only
  if (candidate.stateEventId && (issue.state?.id !== candidate.stateId ||
      issue.state.name !== 'Fechar no Abílio' || issue.state.group !== 'completed' ||
      completionKey(issue.completed_at) !== completionKey(candidate.completedAt))) {
    return { ...reply(200, 'ignored'), reason: 'state_no_longer_eligible' };
  }
  // @end-plane-only
  const event = {
    event_type: closeRequested,
    event_id: `${closeRequested}:${candidate.commentId}`,
    ticket_reference: reference[1] ?? reference[2],
    plane_issue_id: issue.id,
    ...(candidate.confirmedVersion ? { confirmed_version: candidate.confirmedVersion } : {}),
  };
  // @plane-only
  if (candidate.stateEventId) event.event_id = `${closeRequested}:state:${candidate.stateEventId}`;
  // @end-plane-only
  return { event };
}

// TRIAGE_DESTINATION chooses who receives the event. Empty or "hermes" keeps the Hermes delivery.
function deliver(event) {
  const destination = String($env.TRIAGE_DESTINATION ?? '').trim().toLowerCase() || 'hermes';
  const timestamp = String(Math.floor(Date.now() / 1000));
  if (destination === 'hermes') {
    // Hermes polls the requester replies itself, so it never subscribed to this event.
    if (event.event_type === requesterReplied) return { ...reply(200, 'ignored'), reason: 'destination_unsupported' };
    const url = $env.HERMES_BRIDGE_OUTBOUND_URL;
    const secret = $env.HERMES_BRIDGE_OUTBOUND_SECRET;
    if (!/^https?:\/\//i.test(url ?? '') || !secret) return reply(503, 'bridge_unconfigured');
    const body = JSON.stringify(event);
    return {
      destination,
      url,
      body,
      headers: {
        'X-Webhook-Timestamp': timestamp,
        'X-Webhook-Signature-V2': hmac(secret, `${timestamp}.${body}`),
        'X-Request-ID': event.event_id,
      },
    };
  }
  if (destination === 'triagelio') {
    const url = $env.TRIAGELIO_WEBHOOK_URL;
    const secret = $env.TRIAGELIO_WEBHOOK_SECRET;
    if (!openBotUrl.test(url ?? '') || !openBotSecret.test(secret ?? '')) return reply(503, 'bridge_unconfigured');
    // The OpenBot relay sees the event, so it carries only the type, the reference and IDs.
    // The event ID is the delivery ID: OpenBot answers 200 to a repeat for 7 days.
    const body = JSON.stringify({ type: event.event_type, data: event });
    return {
      destination,
      url,
      body,
      headers: {
        'X-OpenBot-Timestamp': timestamp,
        'X-OpenBot-Delivery-Id': event.event_id,
        'X-OpenBot-Signature': `sha256=${hmac(secret, `${timestamp}.${event.event_id}.${body}`)}`,
      },
    };
  }
  return reply(503, 'bridge_unconfigured');
}

function signDelivery() {
  const read = readEvent();
  return read.event ? deliver(read.event) : read;
}

return [{ json: signDelivery() }];
