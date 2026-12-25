import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const hasBash = spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(ROOT, relativePath), 'utf8'));
}

describe('deploy package version bump & CLI manifest alignment', () => {
  it('keeps @elixpo/lixblogs-cli package.json, package-lock.json, and CHANGELOG.md aligned at >= 1.8.2', () => {
    const pkg = readJson('packages/lixblogs-cli/package.json');
    const lock = readJson('packages/lixblogs-cli/package-lock.json');
    const changelog = readFileSync(join(ROOT, 'packages/lixblogs-cli/CHANGELOG.md'), 'utf8');

    const parts = pkg.version.split('.').map(Number);
    assert.equal(parts.length, 3);
    assert.ok(parts.every(Number.isInteger));
    assert.ok(parts[0] > 1 || (parts[0] === 1 && (parts[1] > 8 || (parts[1] === 8 && parts[2] >= 2))));
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages?.['']?.version, pkg.version);
    assert.match(changelog, /^## 1\.8\.2$/m);
  });

  it('deploy.sh checks published versions in a bounded loop for both packages', () => {
    const script = readFileSync(join(ROOT, 'deploy.sh'), 'utf8');
    assert.match(script, /package_version_published\(\)/);
    assert.match(script, /while package_version_published "\$package_name" "\$current_version"/);
    assert.match(script, /npm view "\$package_name@\$version" version --registry "\$registry"/);
    assert.match(script, /\*E404\*/);
  });

  it('keeps bumping until npm reports E404 and fails closed on non-404 errors', { skip: !hasBash }, () => {
    const work = mkdtempSync(join(tmpdir(), 'lixblogs-bump-test-'));
    try {
      const binDir = join(work, 'bin');
      const cliDir = join(work, 'packages', 'lixblogs-cli');
      const editorDir = join(work, 'packages', 'lixeditor');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(cliDir, { recursive: true });
      mkdirSync(editorDir, { recursive: true });

      const deployScript = readFileSync(join(ROOT, 'deploy.sh'), 'utf8');
      writeFileSync(join(work, 'deploy.sh'), deployScript, 'utf8');
      writeFileSync(join(work, 'package-lock.json'), JSON.stringify({
        name: 'lixblogs',
        version: '4.9.62',
        packages: {
          'packages/lixeditor': { version: '2.8.13' },
        },
      }, null, 2));
      writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ name: '@elixpo/lixblogs-cli', version: '1.8.0' }, null, 2));
      writeFileSync(join(editorDir, 'package.json'), JSON.stringify({ name: '@elixpo/lixeditor', version: '2.8.13' }, null, 2));

      // Mock npm binary supporting `view` (simulating 1.8.0, 1.8.1, 2.8.13, 2.8.14 published,
      // E404 for unpublished, and E503 when MOCK_NPM_FAIL=1) and `version patch --no-git-tag-version`.
      const mockNpm = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const published = new Set([
  '@elixpo/lixblogs-cli@1.8.0',
  '@elixpo/lixblogs-cli@1.8.1',
  '@elixpo/lixeditor@2.8.13',
  '@elixpo/lixeditor@2.8.14',
]);
if (args[0] === 'view') {
  if (process.env.MOCK_NPM_FAIL === '1') {
    process.stderr.write('npm error code E503\\nnpm error 503 Service Unavailable\\n');
    process.exit(1);
  }
  const spec = args[1];
  const at = spec.lastIndexOf('@');
  if (at > 0 && published.has(spec)) {
    process.stdout.write(spec.slice(at + 1) + '\\n');
    process.exit(0);
  }
  process.stderr.write('npm error code E404\\nnpm error 404 No match found for version\\n');
  process.exit(1);
}
if (args[0] === 'version') {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const [maj, min, pat] = pkg.version.split('.').map(Number);
  pkg.version = \`\${maj}.\${min}.\${pat + 1}\`;
  fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\\n');
  process.exit(0);
}
process.exit(1);
`;
      const npmPath = join(binDir, 'npm');
      writeFileSync(npmPath, mockNpm, 'utf8');
      chmodSync(npmPath, 0o755);

      const harness = `
set -euo pipefail
SCRIPT_DIR="${work}"
DRY_RUN=false
NO_BUMP=false
BUMP=patch
SELECT_LIXEDITOR=true
SELECT_CLI=true
run_in_dir() { local d="$1"; shift; (cd "$d" && "$@"); }
eval "$(sed -n '/^selected_package_dirs()/,/^package_artifact_dir()/p' "${work}/deploy.sh" | sed '$d')"
bump_selected_packages
`;
      const result = spawnSync('bash', ['-c', harness], {
        cwd: work,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);

      const cliPkg = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8'));
      const editorPkg = JSON.parse(readFileSync(join(editorDir, 'package.json'), 'utf8'));
      const rootLock = JSON.parse(readFileSync(join(work, 'package-lock.json'), 'utf8'));

      assert.equal(cliPkg.version, '1.8.2');
      assert.equal(editorPkg.version, '2.8.15');
      assert.equal(rootLock.packages['packages/lixeditor'].version, '2.8.15');

      const failRes = spawnSync('bash', ['-c', harness], {
        cwd: work,
        env: { ...process.env, MOCK_NPM_FAIL: '1', PATH: `${binDir}:${process.env.PATH}` },
        encoding: 'utf8',
      });
      assert.notEqual(failRes.status, 0);
      assert.match(failRes.stderr, /failed to check/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
