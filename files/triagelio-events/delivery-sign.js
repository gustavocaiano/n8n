// Signs one event for the Triagelio routine on OpenBot. It runs again before each attempt,
// because OpenBot refuses a timestamp more than 5 minutes old.
const { createHmac } = require('crypto');
const { event, attempt = 1 } = $input.first().json;
// Only events that no sender delivers again. Abílio and Plane repeat their own.
const allowed = ['ticket.fix.merged', 'ticket.fix.published', 'vortex.request.created'];

if (!allowed.includes(event?.event_type) || typeof event.event_id !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(event.event_id)) {
  throw new Error('This event is not one of those that go to the Triagelio from here.');
}
const url = $env.TRIAGELIO_WEBHOOK_URL;
const secret = $env.TRIAGELIO_WEBHOOK_SECRET;
if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/[A-Za-z0-9._~\/-]+$/i.test(url ?? '') ||
    !/^whsec_[A-Za-z0-9+\/=_-]{32,}$/.test(secret ?? '')) {
  throw new Error('TRIAGELIO_WEBHOOK_URL or TRIAGELIO_WEBHOOK_SECRET is missing or invalid.');
}

// The OpenBot relay sees the event, so it carries only references, never a requester's text.
const body = JSON.stringify({ type: event.event_type, data: event });
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = createHmac('sha256', secret).update(`${timestamp}.${event.event_id}.${body}`, 'utf8').digest('hex');

return [{
  json: {
    event,
    attempt,
    url,
    body,
    // The event ID is the delivery ID: OpenBot starts nothing for a repeat during 7 days.
    headers: {
      'X-OpenBot-Timestamp': timestamp,
      'X-OpenBot-Delivery-Id': event.event_id,
      'X-OpenBot-Signature': `sha256=${signature}`,
    },
  },
}];
