// n8n Code node: after the delivery and its retries, log a failure as one JSON line in the n8n
// journal (needs CODE_ENABLE_STDOUT=true). Only the event ID and the HTTP status or error code are
// logged: never the URL, the headers, the body or OpenBot's answer.
try {
  const result = $input.first()?.json ?? {};
  // OpenBot answers 202 when the host saves the event and 200 for a delivery ID it already has.
  if (result.statusCode === 200 || result.statusCode === 202) return [];
  const failure = result.error ?? {};
  const status = [failure.statusCode, result.statusCode].find(Number.isInteger) ?? null;
  const code = typeof failure.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(failure.code) ? failure.code : undefined;
  console.log(JSON.stringify({
    event: 'triagelio_delivery_failed',
    // 429, 503 and no answer: the host was busy or offline and the relay kept nothing.
    reason: status === null || status === 429 || status === 503 ? 'triagelio_unavailable' : 'triagelio_rejected',
    event_id: $('Sign Triagelio event').first()?.json?.eventId ?? null,
    http_status: status,
    ...(code ? { error_code: code } : {}),
  }));
} catch {
  // Logging must never turn a confirmed intake into a failed execution.
}
return [];
