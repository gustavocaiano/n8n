// n8n Code node: after the delivery and its retries, log a failure as one JSON line in the n8n
// journal (needs CODE_ENABLE_STDOUT=true) and hand the event to "Keep trying for a day". Only the
// event ID and the HTTP status or error code are logged: never the URL, the headers, the body or
// OpenBot's answer.
try {
  const result = $input.first()?.json ?? {};
  // OpenBot answers 202 when the host saves the event and 200 for a delivery ID it already has.
  if (result.statusCode === 200 || result.statusCode === 202) return [];
  const signed = $('Sign Triagelio event').first()?.json ?? {};
  const failure = result.error ?? {};
  // n8n 3 names the status of a failed request "status"; before it was "statusCode".
  const status = [failure.status, failure.statusCode, result.statusCode].find(Number.isInteger) ?? null;
  const code = typeof failure.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(failure.code) ? failure.code : undefined;
  console.log(JSON.stringify({
    event: 'triagelio_delivery_failed',
    // 429, 503 and no answer: the host was busy or offline and the relay kept nothing.
    reason: status === null || status === 429 || status === 503 ? 'triagelio_unavailable' : 'triagelio_rejected',
    event_id: signed.eventId ?? null,
    http_status: status,
    ...(code ? { error_code: code } : {}),
  }));
  return [{ json: { event: JSON.parse(signed.body).data } }];
} catch {
  // Logging must never turn a confirmed intake into a failed execution.
}
return [];
