import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { prepareEnvironment, environmentFile } from '../deploy-lxc/configure.mjs';
import { configFromEnv } from '../adapter/server.mjs';

const source = { VORTEX_INTAKE_PLANE_API_KEY: 'plane-existing-key', OTHER_SERVICE_TOKEN: 'unrelated-secret' };
test('LXC configuration reuses the Plane key without copying unrelated service secrets', () => {
  const config = prepareEnvironment(source);
  assert.equal(config.adapter.VORTEX_INTAKE_PLANE_API_KEY, source.VORTEX_INTAKE_PLANE_API_KEY);
  assert.equal(config.adapter.OTHER_SERVICE_TOKEN, undefined);
  assert.equal(config.adapter.VORTEX_INTAKE_TOKEN, undefined);
  assert.equal(config.adapter.VORTEX_INTAKE_LISTEN_HOST, '127.0.0.1');
  assert.equal(config.adapter.VORTEX_INTAKE_DATA_DIR, '/var/lib/vortex-intake');
  assert.match(config.shared.VORTEX_INTAKE_TOKEN, /^[a-f0-9]{64}$/);
  assert.deepEqual(parseEnv(environmentFile(config.adapter)), config.adapter);
});
test('reinstall preserves token and operator settings, while refreshing the existing Plane key', () => {
  const first = prepareEnvironment(source);
  const existing = { ...first.adapter, VORTEX_INTAKE_LOGS_RETENTION_DAYS: '30', VORTEX_INTAKE_STORAGE_ORIGINS: 'https://storage.example.com' };
  const second = prepareEnvironment({ ...source, VORTEX_INTAKE_PLANE_API_KEY: 'rotated-key' }, existing, first.shared);
  assert.deepEqual(second.shared, first.shared);
  assert.equal(second.adapter.VORTEX_INTAKE_PLANE_API_KEY, 'rotated-key');
  assert.equal(second.adapter.VORTEX_INTAKE_LOGS_RETENTION_DAYS, '30');
  assert.equal(second.adapter.VORTEX_INTAKE_STORAGE_ORIGINS, 'https://storage.example.com');
});
test('LXC config refuses missing keys, conflicting tokens and environment line injection', () => {
  assert.throws(() => prepareEnvironment({}));
  assert.throws(() => prepareEnvironment({ ...source, VORTEX_INTAKE_TOKEN: 'one' }, {}, { VORTEX_INTAKE_TOKEN: 'two' }), /Conflicting/);
  assert.throws(() => environmentFile({ VORTEX_INTAKE_TOKEN: 'token\nOTHER=bad' }), /Invalid/);
  assert.equal(prepareEnvironment({ ...source, VORTEX_INTAKE_TOKEN: 'keep-existing' }).shared.VORTEX_INTAKE_TOKEN, 'keep-existing');
});
test('native listener defaults to loopback; Docker must explicitly select its private interface', () => {
  const prepared = prepareEnvironment(source);
  const env = { ...prepared.adapter, ...prepared.shared };
  delete env.VORTEX_INTAKE_LISTEN_HOST;
  assert.equal(configFromEnv(env).listenHost, '127.0.0.1');
  assert.equal(configFromEnv({ ...env, VORTEX_INTAKE_LISTEN_HOST: '0.0.0.0' }).listenHost, '0.0.0.0');
  assert.throws(() => configFromEnv({ ...env, VORTEX_INTAKE_LISTEN_HOST: 'public.example.com' }), /Invalid intake listen host/);
});
test('a reinstall configures the Citty console by itself; only an https origin is accepted', () => {
  const { adapter: { VORTEX_INTAKE_CITTY_URL: _, ...before }, shared } = prepareEnvironment(source);
  const { adapter } = prepareEnvironment(source, before, shared);
  assert.equal(adapter.VORTEX_INTAKE_CITTY_URL, 'https://citty.ai.nforensic.site');
  assert.equal(configFromEnv({ ...adapter, ...shared }).cittyUrl, 'https://citty.ai.nforensic.site');
  for (const url of ['http://citty.example.com', 'https://citty.example.com/', 'https://citty.example.com/x', 'https://a:b@citty.example.com', 'citty']) {
    assert.throws(() => configFromEnv({ ...adapter, ...shared, VORTEX_INTAKE_CITTY_URL: url }), undefined, url);
  }
});
test('the installer backup keeps the ledger and leaves the received logs out', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vortex-backup-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'vortex-intake/logs'), { recursive: true });
  writeFileSync(join(root, 'vortex-intake/intake.sqlite'), 'ledger');
  writeFileSync(join(root, 'vortex-intake/logs/VORTEX-14_x.txt'), 'private');
  const command = readFileSync(new URL('../deploy-lxc/install.sh', import.meta.url), 'utf8').match(/^ *(tar .*data\.tgz.*)$/m)[1];
  execFileSync('sh', ['-c', command.replace('/var/lib', root)], { env: { ...process.env, BACKUP: root } });
  assert.deepEqual(execFileSync('tar', ['-tzf', join(root, 'data.tgz')], { encoding: 'utf8' }).trim().split('\n').sort(),
    ['vortex-intake/', 'vortex-intake/intake.sqlite']);
});
