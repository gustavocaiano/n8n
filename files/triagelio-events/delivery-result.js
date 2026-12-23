// 202: OpenBot saved the event. 200: it already had it. Anything else, such as a server that is
// off (503) or a secret that changed (401), is tried again every 10 minutes for a day.
const maxAttempts = 144;
const { statusCode } = $input.first().json;
if (statusCode === 200 || statusCode === 202) return [];

const { event, attempt } = $('Sign event').first().json;
// Two lines in the n8n journal at most: the first failure and the end. Never the URL or the body.
if (attempt === 1 || attempt >= maxAttempts) {
  console.log(JSON.stringify({
    event: attempt >= maxAttempts ? 'triagelio_delivery_failed' : 'triagelio_delivery_delayed',
    event_id: event.event_id,
    http_status: statusCode ?? null,
  }));
}
return attempt >= maxAttempts ? [] : [{ json: { event, attempt: attempt + 1 } }];
