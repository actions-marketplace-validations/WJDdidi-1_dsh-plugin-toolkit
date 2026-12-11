import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { run } from '../lib/exec.mjs';
import { mountClient } from '../lib/testkit/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('a React 18.3.1 production build mounts without React.act', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tk-react18-'));
  const cache = path.join(dir, '.npm-cache');
  const previous = process.env.NODE_ENV;
  try {
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'react18-production-panel',
        version: '1.0.0',
        private: true,
        type: 'module',
        dependencies: {
          jsdom: '26.1.0',
          react: '18.3.1',
          'react-dom': '18.3.1',
        },
      }),
    );
    run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], {
      cwd: dir,
      env: { ...process.env, NODE_ENV: 'development', npm_config_cache: cache },
      stdio: 'pipe',
    });
    await copyFile(path.join(here, '..', 'fixtures', 'client-bundle', 'client.js'), path.join(dir, 'client.js'));

    process.env.NODE_ENV = 'production';
    const panel = await mountClient({ file: path.join(dir, 'client.js'), resolveFrom: dir });
    try {
      assert.match(panel.text(), /Demo panel/u);
      assert.match(panel.text(), /Count 0/u);
    } finally {
      await panel.unmount();
    }
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
