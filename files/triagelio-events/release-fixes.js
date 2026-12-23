// Which of the agents' fixes came out for the first time in this version: the merge commit is in
// this tag and not in the stable version before it. One item, with one event, for each ticket.
const { project, app, version } = $('Verify event').first().json;
const eventType = 'ticket.fix.published';
const commit = /^[0-9a-f]{40}$/;
// The specialists open their threads in openbot/<reference>. A second attempt can add a suffix.
const branch = /^openbot\/(tkt-[0-9]{6}-[a-z0-9]{4}|vrtx-[1-9][0-9]*)(?:-[a-z0-9-]+)?$/;
const maxPages = 10;

const get = (path) => this.helpers.httpRequest({
  method: 'GET',
  url: `https://gitlab.pdmfc.com/api/v4/projects/${encodeURIComponent(project)}${path}`,
  headers: { 'PRIVATE-TOKEN': $env.GITLAB_API_TOKEN },
  json: true,
  timeout: 15000,
});
const numbers = (name) => /^v([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(name)?.slice(1).map(Number);
const byVersion = (a, b) => a.parts[0] - b.parts[0] || a.parts[1] - b.parts[1] || a.parts[2] - b.parts[2];

const tags = (await get('/repository/tags?search=%5Ev&order_by=version&sort=desc&per_page=100'))
  .map((tag) => ({ name: tag.name, parts: numbers(tag.name), sha: tag.commit?.id }))
  .filter((tag) => tag.parts && commit.test(tag.sha))
  .sort(byVersion);
const index = tags.findIndex((tag) => tag.name === version);
if (index < 0) throw new Error(`Tag ${version} of ${project} was not found.`);
const released = tags[index];
const previous = tags[index - 1];
const contains = async (tag, sha) =>
  tag.sha === sha || (await get(`/repository/merge_base?refs[]=${sha}&refs[]=${tag.sha}`)).id === sha;

const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
// Ticket → when the last of its fixes in this version was merged.
const published = new Map();
// Tickets with another fix that is not in this version: still open, or merged after it.
const pending = new Set();
for (let page = 1; page <= maxPages; page += 1) {
  const mrs = await get('/merge_requests?state=all&order_by=updated_at&sort=desc&per_page=100' +
    `&updated_after=${since}&page=${page}`);
  for (const mr of mrs) {
    const reference = branch.exec(mr.source_branch)?.[1].toUpperCase();
    if (!reference || mr.state === 'closed') continue;
    const sha = mr.merge_commit_sha ?? mr.squash_commit_sha;
    if (mr.state !== 'merged') pending.add(reference);
    else if (!commit.test(sha ?? '')) continue;
    else if (!await contains(released, sha)) pending.add(reference);
    else if (!(previous && await contains(previous, sha))) {
      const last = published.get(reference) ?? '';
      published.set(reference, mr.merged_at > last ? mr.merged_at : last);
    }
  }
  if (mrs.length < 100) break;
}

return [...published].map(([reference, mergedAt]) => ({
  json: {
    event: {
      event_type: eventType,
      event_id: `${eventType}:${reference}:${version}`,
      ticket_reference: reference,
      app,
      confirmed_version: version,
      fix_merged_at: mergedAt,
      other_fixes_pending: pending.has(reference),
    },
  },
}));
