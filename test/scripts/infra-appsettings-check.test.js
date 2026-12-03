'use strict';

/**
 * An apply replaces each function app's whole app settings list, so a name set live but missing from
 * the template is deleted. The check must name it, fail, and never print a value.
 */

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const SCRIPT = 'scripts/infra-appsettings-check.sh';

// `STUB_LIVE` maps each existing site to its live names. Values come back only without the name query.
const FAKE_AZ = `#!/usr/bin/env node
const args = process.argv.slice(2);
const live = JSON.parse(process.env.STUB_LIVE);
if (args[0] === 'resource') {
  console.log(Object.keys(live).join('\\n'));
} else {
  const settings = live[args[args.indexOf('-n') + 1]].map((name) => ({ name, value: 'VALUE-' + name }));
  const byName = args[args.indexOf('--query') + 1] === '[].name';
  console.log(byName ? settings.map((s) => s.name).join('\\n') : JSON.stringify(settings));
}
`;

const entry = (name) => `        {\n          name: '${name}'\n          value: 'x'\n        }`;
// A nested array closes with `]` deeper than the block, and a conditional entry still counts.
const bicepModule = (variable, site, names) => `var ${variable} = '${site}-\${environmentName}'
resource app 'Microsoft.Web/sites@2023-12-01' = {
  properties: {
    siteConfig: {
      appSettings: [
${names.map(entry).join('\n')}
        {
          name: 'LIST'
          value: join([
            'a'
          ], ',')
        }
        ...(flag ? [
          {
            name: 'ONLY_WHEN_FLAG'
            value: 'x'
          }
        ] : [])
      ]
      name: 'NOT_A_SETTING'
    }
  }
}
`;

const MODULES = {
  'api-function-flex.bicep': ['apiAppName', 'demi-api-fc', ['ENVIRONMENT', 'COSMOS_ENDPOINT']],
  'pdf-title-worker.bicep': ['appName', 'demi-pdf-title', ['API_URL', 'API_KEY']],
  'secret-rotator.bicep': ['appName', 'demi-secret-rotator', ['VAULT_NAME', 'ROTATE_AFTER']],
  'secret-sync.bicep': ['syncAppName', 'demi-secret-sync', ['SYNC_NAMESPACES', 'SYNC_TARGET']]
};
const declared = (file) => [...MODULES[file][2], 'LIST', 'ONLY_WHEN_FLAG'];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-appsettings-'));
fs.mkdirSync(path.join(tmp, 'scripts/lib'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'azure/modules'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'bin'));
for (const rel of [SCRIPT, 'scripts/lib/azure-env.sh']) fs.copyFileSync(path.join(REPO, rel), path.join(tmp, rel));
for (const [file, [variable, site, names]] of Object.entries(MODULES)) {
  fs.writeFileSync(path.join(tmp, 'azure/modules', file), bicepModule(variable, site, names));
}
fs.writeFileSync(path.join(tmp, 'bin/az'), FAKE_AZ, { mode: 0o755 });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function run(live) {
  const summary = path.join(tmp, 'summary.md');
  fs.writeFileSync(summary, '');
  const r = spawnSync('bash', [path.join(tmp, SCRIPT), 'test'], {
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, STUB_LIVE: JSON.stringify(live), GITHUB_STEP_SUMMARY: summary }
  });
  return { ...r, summary: fs.readFileSync(summary, 'utf8') };
}

const allLive = () => Object.fromEntries(Object.entries(MODULES).map(([file, [, site]]) => [`${site}-test`, declared(file)]));

test('infra-appsettings-check.sh passes when every live name is in its template', () => {
  const r = run(allLive());
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  for (const site of Object.keys(allLive())) assert.match(r.stdout, new RegExp(`^- ✓ ${site}: 4 live names`, 'm'));
  assert.strictEqual(r.summary, r.stdout);
});

test('infra-appsettings-check.sh exits 5 naming a live setting the template lacks, and prints no value', () => {
  const live = allLive();
  live['demi-pdf-title-test'] = [...live['demi-pdf-title-test'], 'SET_BY_HAND'];
  const r = run(live);
  assert.strictEqual(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stdout, /^- ✗ demi-pdf-title-test: 5 live names, 1 not in azure\/modules\/pdf-title-worker\.bicep$/m);
  assert.match(r.stdout, /^ {2}- SET_BY_HAND$/m);
  assert.match(r.stdout, /^- ✓ demi-api-fc-test/m);
  assert.doesNotMatch(r.stdout + r.stderr + r.summary, /VALUE-/);
  assert.strictEqual(r.summary, r.stdout);
});

test('infra-appsettings-check.sh skips a site that does not exist', () => {
  const live = allLive();
  delete live['demi-secret-sync-test'];
  const r = run(live);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^- demi-secret-sync-test does not exist; skipped$/m);
});

test('infra-appsettings-check.sh maps every module that declares app settings', () => {
  const dir = path.join(REPO, 'azure/modules');
  const withSettings = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.bicep') && /^ *appSettings: \[/m.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  const mapped = [...fs.readFileSync(path.join(REPO, SCRIPT), 'utf8').matchAll(/^ {2}'([a-z-]+\.bicep) \w+'$/gm)].map((m) => m[1]);
  assert.deepStrictEqual(withSettings.sort(), mapped.sort());
  assert.deepStrictEqual(Object.keys(MODULES).sort(), mapped.sort());
});
