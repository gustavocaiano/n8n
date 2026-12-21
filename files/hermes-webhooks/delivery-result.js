// Turns the receiver's answer into the answer for the sender. Any non-2xx makes the
// Abílio outbox and Plane deliver the same event again later.
const { statusCode } = $input.first().json;
const { destination } = $('Sign delivery').first().json;

function deliveryResult() {
  if (statusCode === 202) return { status: 202, result: 'accepted' };
  if (statusCode === 200) return { status: 200, result: 'duplicate' };
  if (destination !== 'triagelio') return { status: 502, result: 'hermes_unavailable' };
  // OpenBot keeps nothing while its host is busy or offline (429, 503, no answer): retry later.
  // Other answers need a fix on our side (secret, URL, clock), so they stay distinct in the logs.
  if (statusCode === undefined || statusCode === 429 || statusCode === 503) {
    return { status: 503, result: 'triagelio_unavailable' };
  }
  return { status: 502, result: 'triagelio_rejected' };
}

return [{ json: deliveryResult() }];
