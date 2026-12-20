// n8n Code node: after a CONFIRMED intake, prepare the event for the Triagelio routine on OpenBot.
// It runs after the response to Vortex (v2) or after the legacy completion, like the Telegram
// notice, so it can only add an event: any problem returns no items and never affects Vortex or
// the Plane ticket. Off unless TRIAGE_DESTINATION=triagelio. The next node reads the work item to
// learn its reference (VRTX-…): the adapter answers with the UUID only.
// Failures are logged as one JSON line in the n8n journal (needs CODE_ENABLE_STDOUT=true).
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (reason) => {
  console.log(JSON.stringify({ event: 'triagelio_delivery_failed', reason }));
  return [];
};
try {
  const destination = String($env.TRIAGE_DESTINATION ?? '').trim().toLowerCase() || 'hermes';
  if (destination === 'hermes') return [];
  const request = $('Normalize request').first()?.json ?? {};
  if (request.valid !== true) return [];
  const outcome = $('Validate confirmation').first()?.json ?? {};
  const response = outcome.response ?? {};
  if (outcome.httpStatus !== 200 || response.status !== 'completed' || !uuid.test(response.work_item_id ?? '')) return [];
  if (destination !== 'triagelio') return fail('destination_invalid');

  const config = $('Config').first()?.json ?? {};
  const { planeUrl, planeWorkspace, planeProject } = config;
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(planeUrl ?? '') || !/^[a-z0-9_-]+$/i.test(planeWorkspace ?? '') ||
      !uuid.test(planeProject ?? '') || !$env.VORTEX_INTAKE_PLANE_API_KEY ||
      !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/[A-Za-z0-9._~\/-]+$/i.test($env.TRIAGELIO_WEBHOOK_URL ?? '') ||
      !/^whsec_[A-Za-z0-9+\/=_-]{32,}$/.test($env.TRIAGELIO_WEBHOOK_SECRET ?? '')) {
    return fail('triagelio_unconfigured');
  }
  const workItemId = response.work_item_id.toLowerCase();
  return [{ json: {
    issueUrl: `${planeUrl}/api/v1/workspaces/${planeWorkspace}/projects/${planeProject}/work-items/${workItemId}/`,
    workItemId,
    // Only v2 requests carry a request ID. Plane and the logs keep it in lower case.
    ...(typeof response.request_id === 'string' && uuid.test(response.request_id)
      ? { requestId: response.request_id.toLowerCase() } : {}),
  } }];
} catch {
  return fail('triagelio_event_failed');
}
