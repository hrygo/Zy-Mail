import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const groups = [
  {
    heading: 'Setup & Installation',
    targets: [
      'check-node',
      'install',
      'install-skill',
      'install-cli',
      'install-playwright',
      'setup',
      'dev-link',
    ],
  },
  {
    heading: 'Services (WebUI & Keepalive)',
    targets: [
      'webui',
      'webui-install',
      'webui-uninstall',
      'keepalive-install',
      'keepalive-uninstall',
      'services-install',
      'services-uninstall',
    ],
  },
  {
    heading: 'Build & Verification',
    targets: ['pack', 'dist', 'check', 'test'],
  },
  {
    heading: 'Housekeeping',
    targets: ['clean', 'uninstall'],
  },
];

function stripAnsi(value) {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('make help exposes public targets in coherent groups', () => {
  const result = spawnSync('make', ['help'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);

  const output = stripAnsi(result.stdout);
  const positions = groups.map(({ heading }) => output.indexOf(heading));

  assert.ok(positions.every((position) => position >= 0), 'all command groups should be present');
  assert.deepEqual(
    [...positions].sort((left, right) => left - right),
    positions,
    'command groups should be ordered from setup to housekeeping',
  );

  groups.forEach((group, index) => {
    const start = positions[index];
    const end = positions[index + 1] ?? output.length;
    const body = output.slice(start, end);

    group.targets.forEach((target) => {
      const targetPattern = new RegExp(`^\\s+${escapeRegExp(target)}\\s`, 'm');
      assert.match(body, targetPattern, `${target} should be listed under ${group.heading}`);
    });
  });
});
