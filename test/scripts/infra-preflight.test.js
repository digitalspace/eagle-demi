'use strict';

/**
 * appSettings is a whole-collection PUT: a name missing from the vault deploys as an empty credential
 * with no error, so the preflight refuses first and each refusal names what is missing.
 */

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');

// Pages of two names, so a script that ignores nextLink misses most of the vault. `STUB_FND` is the
// last successful foundation deployment's name; an empty `STUB_DEVBOX_RG` means no VM.
const FAKE_AZ = `#!/usr/bin/env node
const args = process.argv.slice(2);
const env = process.env;
const cmd = args.slice(0, 2).join(' ');
if (cmd === 'rest --method') {
  if (env.STUB_REST_FAIL) process.exit(1);
  const url = args[args.indexOf('--url') + 1];
  const names = env.STUB_VAULT_NAMES.split('\\n').filter(Boolean);
  const pageNo = Number((/skiptoken=(\\d+)/.exec(url) || [0, 0])[1]);
  const page = { value: names.slice(pageNo * 2, pageNo * 2 + 2).map(name => ({ name })) };
  if (pageNo * 2 + 2 < names.length) page.nextLink = url.replace(/&\\$skiptoken=\\d+$/, '') + '&$skiptoken=' + (pageNo + 1);
  console.log(JSON.stringify(page));
} else if (cmd === 'resource list') {
  console.log(env.STUB_DEVBOX_RG || '');
} else if (cmd === 'vm show') {
  console.log(env.STUB_VM_KEY || '');
} else if (cmd === 'deployment group') {
  console.log(env.STUB_FND || 'None');
}
`;

// key-vault.bicep `requiredSecretNames` plus main.test.bicepparam `optionalSecretNames`, written out:
// a list parsed from the script's own source would agree with it when both are wrong.
const VAULT_NAMES = [
  'admin-api-key',
  'track-client-secret',
  'role-sync-client-secret',
  'docling-api-key',
  'minio-access-key',
  'minio-secret-key',
  'analytics-shared-header',
  'analytics-audit-header',
  'notify-api-key',
  'edge-secret',
  'access-gate-password',
  'openshift-token-test',
  'dev-openshift-token',
  'pdf-title-worker-api-key',
  'eagle-sync-out-client-secret',
  'edge-ban-policy',
  'extraction-job-api-key',
  'core-client-secret',
  'centre-kc-read-secret',
  'centre-kc-manage-secret'
];

const GOOD_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI0 demo';

// Known history (base, fnd, app; one worktree per non-module input off app): the suite's own
// checkout may be shallow, so it cannot serve.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-preflight-'));
const fixture = path.join(tmp, 'repo');
const worktrees = { main: path.join(tmp, 'main-edit'), params: path.join(tmp, 'params-edit') };
const shas = {};
{
  const git = (cwd, ...args) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args
  ], { cwd, encoding: 'utf8' }).trim();
  const copy = (rel) => {
    fs.mkdirSync(path.dirname(path.join(fixture, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), path.join(fixture, rel));
  };
  const commit = (name, cwd = fixture) => {
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', name);
    shas[name] = git(cwd, 'rev-parse', '--short', 'HEAD');
  };

  fs.mkdirSync(fixture);
  git(fixture, 'init', '-q');
  ['scripts/infra-preflight.sh', 'scripts/lib/azure-env.sh', 'azure/modules/key-vault.bicep',
    'azure/main.bicep', 'azure/main.test.bicepparam'].forEach(copy);
  commit('base');
  fs.writeFileSync(path.join(fixture, 'azure/modules/identity.bicep'), '// identity\n');
  commit('fnd');
  fs.writeFileSync(path.join(fixture, 'azure/modules/devbox.bicep'), '// devbox\n');
  commit('app');

  for (const [name, rel] of [['main', 'azure/main.bicep'], ['params', 'azure/main.test.bicepparam']]) {
    git(fixture, 'worktree', 'add', '-q', '-b', `${name}-edit`, worktrees[name], 'HEAD');
    fs.appendFileSync(path.join(worktrees[name], rel), '// edited\n');
    commit(`${name}-edit`, worktrees[name]);
  }
}
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/**
 * Run the script copy in `root` (the fixture by default) for `test` with a stubbed `az`.
 * `env` overrides the stub inputs and the script's own environment.
 */
function run(env = {}, root = fixture) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-preflight-bin-'));
  fs.writeFileSync(path.join(bin, 'az'), FAKE_AZ, { mode: 0o755 });

  // Stripped first: values exported in the shell that runs the suite would decide what these runs see.
  const childEnv = { ...process.env };
  for (const name of ['DEVBOX_SSH_PUBLIC_KEY', 'FORCE_FOUNDATION', 'GITHUB_OUTPUT']) delete childEnv[name];
  Object.assign(childEnv, {
    PATH: `${bin}:${process.env.PATH}`,
    STUB_VAULT_NAMES: VAULT_NAMES.join('\n'),
    STUB_DEVBOX_RG: 'c4b0a8-test-rg',
    STUB_VM_KEY: GOOD_KEY,
    STUB_FND: `infra-fnd-${shas.fnd}-120000`,
    DEVBOX_SSH_PUBLIC_KEY: GOOD_KEY
  }, env);
  for (const [name, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[name];

  try {
    return spawnSync('bash', [path.join(root, 'scripts/infra-preflight.sh'), 'test'], {
      encoding: 'utf8',
      timeout: 15000,
      env: childEnv
    });
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

const without = (name) => VAULT_NAMES.filter((n) => n !== name).join('\n');

test('infra-preflight.sh vault check', async (t) => {
  await t.test('passes, across every page of the listing, when the vault is complete', async () => {
    const r = run();

    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /^deploy_extraction_job=true$/m);
  });

  await t.test('refuses, and names the secret, when the vault is missing a required one', async () => {
    const r = run({ STUB_VAULT_NAMES: without('admin-api-key') });

    assert.strictEqual(r.status, 3, 'a missing secret name is exit 3, the documented refusal');
    assert.match(r.stderr, /admin-api-key is not in demi-kv-test/);
    assert.match(r.stderr, /az keyvault secret set/, 'and how to fix it');
    assert.doesNotMatch(r.stdout, /foundation=/, 'no outputs, so the workflow cannot deploy on');
  });

  await t.test('checks the optional names the param file adds, not only the required list', async () => {
    // openshift-token-test is named in azure/main.test.bicepparam alone.
    const r = run({ STUB_VAULT_NAMES: without('openshift-token-test') });

    assert.strictEqual(r.status, 3);
    assert.match(r.stderr, /openshift-token-test is not in demi-kv-test/);
  });

  await t.test('skips only the extraction job when its key is missing', async () => {
    // Only the job module grants on this secret, so the rest of the template still deploys.
    const r = run({ STUB_VAULT_NAMES: without('extraction-job-api-key') });

    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /^deploy_extraction_job=false$/m);
  });

  await t.test('says the read failed, not that every secret is missing, when listing fails', async () => {
    const r = run({ STUB_REST_FAIL: '1' });

    assert.strictEqual(r.status, 1, 'a failed read is a distinct exit code from a missing-name refusal');
    assert.match(r.stderr, /listing secret names in demi-kv-test failed/);
    assert.doesNotMatch(r.stderr, /is not in demi-kv-test/);
  });
});

test('infra-preflight.sh devbox key check', async (t) => {
  await t.test('names an unset key instead of dying on it under set -u', async () => {
    const r = run({ DEVBOX_SSH_PUBLIC_KEY: undefined });

    assert.doesNotMatch(r.stderr, /unbound variable/);
    assert.strictEqual(r.status, 3);
    assert.match(r.stderr, /DEVBOX_SSH_PUBLIC_KEY is empty/);
  });

  await t.test('reads a whitespace-only value as empty', async () => {
    const r = run({ DEVBOX_SSH_PUBLIC_KEY: ' ' });

    assert.strictEqual(r.status, 3);
    assert.match(r.stderr, /DEVBOX_SSH_PUBLIC_KEY is empty/);
  });

  await t.test('refuses a value that is not an OpenSSH public key', async () => {
    const r = run({ DEVBOX_SSH_PUBLIC_KEY: '/home/demi/.ssh/id_ed25519' });

    assert.strictEqual(r.status, 3);
    assert.match(r.stderr, /not an OpenSSH public key/);
  });

  await t.test('refuses a key that differs from the live VM, which ARM cannot change', async () => {
    const r = run({ STUB_VM_KEY: 'ssh-ed25519 AAAAOTHERKEY demo' });

    assert.strictEqual(r.status, 3);
    assert.match(r.stderr, /differs from the key demi-devbox-test was built with/);
  });

  await t.test('accepts a well-formed key when the VM does not exist yet', async () => {
    const r = run({ STUB_DEVBOX_RG: '', STUB_VM_KEY: '' });

    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /^devbox_exists=false$/m, 'so the template sets the OS disk type on create');
  });
});

test('infra-preflight.sh foundation decision', async (t) => {
  await t.test('deploys the foundation when a foundation module changed since infra-fnd-<sha>', async () => {
    const r = run({ STUB_FND: `infra-fnd-${shas.base}-120000` });

    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /^foundation=true$/m);
    assert.match(r.stdout, /azure\/modules\/identity\.bicep/, 'and names the file that changed');
  });

  // Both decide what the foundation modules deploy, so an edit to either alone must apply them.
  for (const [name, file] of [['main', 'azure/main.bicep'], ['params', 'azure/main.test.bicepparam']]) {
    await t.test(`deploys the foundation when only ${file} changed since infra-fnd-<sha>`, async () => {
      const r = run({ STUB_FND: `infra-fnd-${shas.app}-120000` }, worktrees[name]);

      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stdout, /^foundation=true$/m);
      assert.ok(r.stdout.includes(`    ${file}\n`), `and names ${file}`);
    });
  }

  await t.test('stays application-only when only an application module changed', async () => {
    const r = run();

    assert.match(r.stdout, /^foundation=false$/m);
  });

  await t.test('deploys the foundation when none was ever recorded', async () => {
    const r = run({ STUB_FND: '' });

    assert.match(r.stdout, /^foundation=true$/m);
  });

  await t.test('deploys the foundation when FORCE_FOUNDATION asks for it', async () => {
    const r = run({ FORCE_FOUNDATION: 'true' });

    assert.match(r.stdout, /^foundation=true$/m);
  });
});

test('infra-preflight.sh writes its outputs to $GITHUB_OUTPUT when set', () => {
  const out = path.join(fixture, 'github-output');
  const r = run({ GITHUB_OUTPUT: out, STUB_VAULT_NAMES: without('extraction-job-api-key') });

  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(out, 'utf8'), 'deploy_extraction_job=false\ndevbox_exists=true\nfoundation=false\n');
});
