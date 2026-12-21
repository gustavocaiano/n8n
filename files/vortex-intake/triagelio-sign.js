// n8n Code node: turn the work item read from Plane into the OpenBot event for the Triagelio.
// The event carries only the type, the reference (VRTX-…) and IDs: the OpenBot relay sees it,
// and the Triagelio reads the request itself through the Executor. Any problem logs one line
// and returns no items; the response to Vortex already went out.
const eventType = 'vortex.request.created';
const fail = (reason, extra = {}) => {
  console.log(JSON.stringify({ event: 'triagelio_delivery_failed', reason, ...extra }));
  return [];
};
try {
  const { createHmac } = require('crypto');
  const candidate = $('Build Triagelio event').first().json;
  const { statusCode, body: issue, error } = $input.first()?.json ?? {};
  // The work item UUID tells the operator which intake got no event; it is not personal data.
  const workItem = { plane_work_item_id: candidate.workItemId };
  if (error || statusCode !== 200 || !issue) {
    const status = Number.isInteger(error?.statusCode) ? error.statusCode : statusCode;
    return fail('plane_unavailable', { ...workItem, http_status: Number.isInteger(status) ? status : null });
  }
  const project = issue.project;
  const identifier = project?.identifier;
  if (issue.id !== candidate.workItemId || !Number.isSafeInteger(issue.sequence_id) || issue.sequence_id < 1 ||
      project?.id !== $('Config').first().json.planeProject || typeof identifier !== 'string' ||
      !/^[A-Z0-9]{1,12}$/.test(identifier)) {
    return fail('plane_unexpected', workItem);
  }

  const reference = `${identifier}-${issue.sequence_id}`;
  const event = {
    event_type: eventType,
    event_id: `${eventType}:${reference}`,
    ticket_reference: reference,
    plane_work_item_id: issue.id,
    ...(candidate.requestId ? { request_id: candidate.requestId } : {}),
  };
  // OpenBot format. The event ID is the delivery ID, so a replayed intake gets 200 for 7 days.
  const body = JSON.stringify({ type: eventType, data: event });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', $env.TRIAGELIO_WEBHOOK_SECRET)
    .update(`${timestamp}.${event.event_id}.${body}`, 'utf8').digest('hex');
  return [{ json: {
    url: $env.TRIAGELIO_WEBHOOK_URL,
    body,
    eventId: event.event_id,
    headers: {
      'X-OpenBot-Timestamp': timestamp,
      'X-OpenBot-Delivery-Id': event.event_id,
      'X-OpenBot-Signature': `sha256=${signature}`,
    },
  } }];
} catch {
  return fail('triagelio_event_failed');
}
