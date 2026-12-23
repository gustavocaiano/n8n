// A version is in use when the image on the server was built after the version's commit. This public
// file is created in every build, so its date is the date of the running image. The Abílio server
// looks for new images every 5 minutes, but one version took an hour to arrive.
const manifest = 'https://ab.sv.nforensic.com/build/manifest.json';
const maxTurns = 144; // One every 10 minutes, for a day.
const { project, version } = $('Verify event').first().json;
const turn = ($input.first().json.turn ?? 0) + 1;

const isRunning = async () => {
  // The Vortex has no address to ask. Its versions wait half an hour.
  if (project !== 'novaforensic/abilio') return turn >= 3;
  try {
    const tag = await this.helpers.httpRequest({
      method: 'GET',
      url: `https://gitlab.pdmfc.com/api/v4/projects/${encodeURIComponent(project)}/repository/tags/${version}`,
      headers: { 'PRIVATE-TOKEN': $env.GITLAB_API_TOKEN },
      json: true,
      timeout: 15000,
    });
    const { headers } = await this.helpers.httpRequest({
      method: 'GET', url: manifest, json: true, returnFullResponse: true, timeout: 15000,
    });
    return Date.parse(headers['last-modified']) >= Date.parse(tag.commit.committed_date);
  } catch {
    // The Abílio restarts to change version, and GitLab can be off: ask again in the next turn.
    return false;
  }
};

const running = await isRunning();
if (!running && turn >= maxTurns) {
  console.log(JSON.stringify({ event: 'triagelio_release_not_running', project, version }));
  return [];
}
return [{ json: { running, turn } }];
