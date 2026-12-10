import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const temp = mkdtempSync(join(tmpdir(), 'sockker-package-check-'));

function run(command, args, options = {}) {
  execFileSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    ...options,
  });
}

try {
  const packOutput = execFileSync(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', temp],
    { cwd: root, encoding: 'utf8' },
  );
  const [packed] = JSON.parse(packOutput);

  if (!packed?.filename || !Array.isArray(packed.files)) {
    throw new Error('npm pack did not return package metadata');
  }

  const files = new Set(packed.files.map(({ path }) => path));
  const required = [
    'package.json',
    'README.md',
    'LICENSE',
    'docs/api.md',
    'docs/architecture.md',
    'bench/README.md',
    'dist/index.js',
    'dist/index.cjs',
    'dist/index.d.ts',
    'dist/index.d.cts',
  ];

  for (const path of required) {
    if (!files.has(path)) {
      throw new Error(`Package is missing required file: ${path}`);
    }
  }

  for (const path of files) {
    if (
      path.startsWith('src/') ||
      path.startsWith('test/') ||
      (path.startsWith('bench/') && path !== 'bench/README.md') ||
      path.startsWith('.github/')
    ) {
      throw new Error(`Development file included in package: ${path}`);
    }
  }

  const tarball = join(temp, packed.filename);

  writeFileSync(join(temp, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', [
    'install',
    '--prefix',
    temp,
    '--no-save',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    tarball,
  ]);

  const esmSmoke = `
    import * as sockker from '@sockker/core';
    const required = ['SequenceBuffer', 'RecoveryCoordinator', 'CheckpointManager', 'WebSocketClient'];
    for (const name of required) {
      if (typeof sockker[name] !== 'function') throw new Error('Missing ESM export: ' + name);
    }
  `;

  writeFileSync(join(temp, 'consumer.mjs'), esmSmoke);
  run(process.execPath, [join(temp, 'consumer.mjs')], { cwd: temp });

  const cjsSmoke = `
    const sockker = require('@sockker/core');
    const required = ['SequenceBuffer', 'RecoveryCoordinator', 'CheckpointManager', 'WebSocketClient'];
    for (const name of required) {
      if (typeof sockker[name] !== 'function') throw new Error('Missing CommonJS export: ' + name);
    }
  `;

  writeFileSync(join(temp, 'consumer.cjs'), cjsSmoke);
  run(process.execPath, [join(temp, 'consumer.cjs')], { cwd: temp });

  const esmTypes = `
    import { SequenceBuffer } from '@sockker/core';
    import type { SequencedEvent } from '@sockker/core';
    const buffer = new SequenceBuffer<string>();
    const event: SequencedEvent<string> = { sequence: 1, payload: 'ok' };
    buffer.accept(event);
  `;
  const cjsTypes = `
    import sockker = require('@sockker/core');
    import type { SequencedEvent } from '@sockker/core';
    const buffer = new sockker.SequenceBuffer<string>();
    const event: SequencedEvent<string> = { sequence: 1, payload: 'ok' };
    buffer.accept(event);
  `;

  writeFileSync(join(temp, 'consumer.mts'), esmTypes);
  writeFileSync(join(temp, 'consumer.cts'), cjsTypes);

  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

  run(
    process.execPath,
    [
      tsc,
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      join(temp, 'consumer.mts'),
      join(temp, 'consumer.cts'),
    ],
    { cwd: temp },
  );

  process.stdout.write(
    `Package verification passed: ${packed.filename} (${packed.size} bytes, ${files.size} files)\\n`,
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
