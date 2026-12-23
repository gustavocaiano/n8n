import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { digest } from '../adapter/contract.mjs';
import { PlaneError } from '../adapter/plane.mjs';
import { createIntakeServer } from '../adapter/server.mjs';
import { logSignatures } from '../adapter/signature.mjs';
import { payload, setup, logsFile, withLogs, textFile } from './helpers.mjs';

// Citty keeps the logs part and sends `diagnostic` in its place.
const requestId = '4B258DC1-9fa4-468d-8aac-107142d6fb11';
const file = logsFile('# Vortex\n[2026-12-21 11:58:43] vortex.ERROR: {"exception_type":"App\\\\Foo","exception_file":"app/Foo.php","exception_line":12}\n');
const diagnostic = { hours: 48, bytes: file.bytes.length, truncated: false, sha256: digest(file.bytes),
  expires_at: '2027-01-07T10:00:00Z', signatures: logSignatures(file.bytes.toString()) };
const report = { ...payload, request_id: requestId, diagnostic };
const sameAsLogs = { ...withLogs(file), request_id: requestId };
const ref = `VORTEX-14_${requestId.toLowerCase()}.txt`;
const link = `https://citty.invalid/bug-reports/${requestId.toLowerCase()}`;

async function serve(t, options) {
  const ctx = setup(t, 20_000, options);
  const http = createIntakeServer(ctx.intake, 'test-token', { warn() {} });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  t.after(() => { http.closeAllConnections(); http.close(); });
  const url = `http://127.0.0.1:${http.address().port}/intake`;
  const post = async (body, attachment) => {
    let init = { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    if (attachment) {
      const form = new FormData(); form.append('payload', JSON.stringify(body));
      form.append('attachment', new Blob([attachment.bytes], { type: attachment.type }), attachment.name);
      init = { headers: {}, body: form };
    }
    const response = await fetch(url, { method: 'POST', ...init, headers: { ...init.headers, 'X-Vortex-Intake-Token': 'test-token' } });
    return { status: response.status, body: await response.json() };
  };
  return { ...ctx, post, html: () => ctx.plane.issues[0].description_html };
}
function runNode(name, item, references) {
  const workflow = JSON.parse(readFileSync(new URL('../../../workflows/vortex-intake.workflow.json', import.meta.url), 'utf8'));
  const source = workflow.nodes.find((node) => node.name === name).parameters.jsCode;
  return vm.runInNewContext(`(function(){${source}\n})()`, { $input: { first: () => item }, $: (ref) => ({ first: () => references[ref] }) })[0].json;
}

test('diagnostic: JSON writes the note with the Citty link, and no file or one-time link', async (t) => {
  const ctx = await serve(t, { links: true });
  const result = await ctx.post(report);
  assert.equal(result.status, 200); assert.equal(result.body.logs_ref, ref);
  assert.ok(ctx.html().endsWith('<p><strong>O utilizador enviou logs das últimas 48 horas.</strong><br>' +
    `${file.bytes.length} bytes, truncado: não; guardados no Citty até 2027-01-07.</p>` +
    `<p><strong>Assinatura técnica:</strong></p><ul><li><code>sig:${diagnostic.signatures[0].sig}</code> <code>App\\Foo</code> em <code>app/Foo.php:12</code></li></ul>` +
    `<p><a href="${link}" rel="noopener noreferrer nofollow">Abrir no Citty</a> — só abre a administradores do Citty, pela VPN.</p>`), ctx.html());
  assert.deepEqual(readdirSync(ctx.logsDir), []); assert.equal(ctx.links.refs().size, 0);
  // The workflow's own gates accept both the request and the answer.
  const request = runNode('Normalize request', {}, { Webhook: { json: { headers: { 'content-type': 'application/json' }, body: report } } });
  assert.equal(request.valid, true); assert.deepEqual(request.payload.diagnostic, diagnostic);
  const gate = runNode('Validate confirmation', { json: { statusCode: 200, body: result.body } }, { 'Normalize request': { json: request } });
  assert.equal(gate.httpStatus, 200); assert.equal(gate.response.logs_ref, ref);
});

test('diagnostic: multipart carries the attachment, and a replay changes nothing', async (t) => {
  const ctx = await serve(t);
  const first = await ctx.post(report, textFile());
  assert.equal(first.status, 200); assert.ok(first.body.attachment_id); assert.ok(ctx.html().includes(link));
  assert.deepEqual(await ctx.post({ ...report, reported_at: 'later' }, textFile()), first);
  assert.equal(ctx.plane.count('createIssue'), 1); assert.equal(ctx.plane.count('updateDescription'), 1);
});

test('diagnostic: a lost Plane answer is retried without a second ticket', async (t) => {
  const ctx = await serve(t);
  ctx.plane.fail('updateDescription', new PlaneError(0), true);
  assert.equal((await ctx.post(report)).status, 502);
  assert.equal((await ctx.post(report)).status, 200);
  assert.equal(ctx.plane.count('createIssue'), 1); assert.equal(ctx.html().match(/bug-reports/g).length, 1);
});

test('diagnostic: continues a report that first failed with the logs part, and drops its local copy', async (t) => {
  for (const [fault, copies] of [['createIssue', 0], ['updateDescription', 1]]) {
    const ctx = await serve(t, { links: true });
    ctx.plane.fail(fault, new PlaneError(503), true);
    await assert.rejects(ctx.intake.submit(sameAsLogs, null, file));
    assert.equal(readdirSync(ctx.logsDir).length, copies);
    const result = await ctx.post(report);
    assert.equal(result.status, 200, JSON.stringify(result.body)); assert.equal(result.body.logs_ref, ref);
    assert.equal(ctx.plane.issues.length, 1); assert.ok(ctx.html().includes(link)); assert.ok(!ctx.html().includes('#t='));
    assert.deepEqual(readdirSync(ctx.logsDir), []);
  }
  // Already noted with the logs part (only the attachment failed), or fully completed: that note stays.
  const ctx = await serve(t, { links: true });
  ctx.plane.fail('upload', new PlaneError(503));
  await assert.rejects(ctx.intake.submit(sameAsLogs, textFile(), file));
  const note = ctx.html();
  assert.equal((await ctx.post(report, textFile())).status, 200);
  assert.equal(ctx.html(), note); assert.deepEqual(readdirSync(ctx.logsDir), [ref]);
  assert.equal((await ctx.post({ ...report, diagnostic: { ...diagnostic, sha256: '0'.repeat(64) } }, textFile())).body.code, 'request_id_conflict');
});

test('diagnostic: anything outside the contract is refused before Plane', async (t) => {
  const ctx = await serve(t);
  const [signature] = diagnostic.signatures;
  const sig = (extra) => ({ signatures: [{ ...signature, ...extra }] });
  for (const extra of [{ hours: 24 }, { bytes: 0 }, { bytes: 2_097_153 }, { bytes: '10' }, { truncated: 'false' },
    { sha256: diagnostic.sha256.toUpperCase() }, { sha256: 'abc' }, { expires_at: undefined }, { expires_at: '2027-01-07' },
    { expires_at: '2027-02-30T10:00:00Z' }, { expires_at: '2027-01-07T10:00:00+01:00' }, { signatures: undefined },
    { signatures: Array(4).fill(signature) }, { signatures: [null] }, sig({ sig: 'xyz' }), sig({ cls: 'App\\Foo<b>' }),
    sig({ frame: '/etc/passwd:1' }), sig({ frame: '../app/Foo.php:12' }), sig({ frame: 'app/Foo.php' }), sig({ frame: 'app/A B.php:1' }), sig({ count: 0 })]) {
    const result = await ctx.post({ ...report, diagnostic: { ...diagnostic, ...extra } });
    assert.deepEqual([result.status, result.body.code], [422, 'invalid_diagnostic'], JSON.stringify(extra));
  }
  const { schema_version, request_id, ...legacy } = report;
  for (const body of [{ ...report, diagnostic: null }, { ...report, type: 'feature' }, { ...report, logs: { included: false } }, legacy]) {
    assert.equal((await ctx.post(body)).body.code, 'invalid_diagnostic');
  }
  await assert.rejects(ctx.intake.submit({ ...report, logs: sameAsLogs.logs }, null, file), { code: 'invalid_diagnostic' });
  assert.equal(ctx.plane.calls.length, 0);
});

test('diagnostic: a link sent in the request never reaches the ticket', async (t) => {
  const ctx = await serve(t);
  const evil = 'https://evil.invalid/x';
  assert.equal((await ctx.post({ ...report, diagnostic: { ...diagnostic, url: evil, link: evil } })).status, 200);
  assert.ok(ctx.html().includes(link)); assert.ok(!ctx.html().includes('evil.invalid'));
});
