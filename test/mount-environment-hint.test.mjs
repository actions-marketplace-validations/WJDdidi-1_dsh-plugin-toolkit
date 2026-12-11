/**
 * A missing test dependency is not a broken bundle. `verify` used to report it
 * as "the installed bundle does not mount", which is the first place a user
 * looks when the real problem is the plugin folder. The message now says the
 * bundle was not tried, and names the folder to install in the way the
 * terminal sees it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { forShell, requireFrom, TESTKIT_ENVIRONMENT_ERROR } from '../lib/testkit/env.mjs';
import { mountFailureMessage } from '../lib/verify.mjs';

const ABSENT = 'dsh-plugin-toolkit-absent-dependency';
const INSTALL = 'npm install --save-dev jsdom react react-dom';

function missing(resolveFrom) {
  try {
    requireFrom(ABSENT, resolveFrom);
  } catch (error) {
    return error;
  }
  assert.fail(`${ABSENT} resolved, so the hint cannot be reached`);
}

/** Run a callback with the working directory inside a scratch folder. */
function inScratch(callback) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-env-hint-'));
  const previous = process.cwd();
  process.chdir(base);
  try {
    return callback({ base, plugin: path.join(base, 'hello-dsh') });
  } finally {
    process.chdir(previous);
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('the plugin folder is the working directory: the hint has no path', () => {
  inScratch(() => {
    const error = missing(process.cwd());
    assert.equal(error.code, TESTKIT_ENVIRONMENT_ERROR);
    assert.equal(
      error.message,
      `testkit needs ${ABSENT} where the plugin is installed: run ${INSTALL} in this directory`,
    );
    // The same error as `verify` reports it.
    assert.equal(mountFailureMessage(error), `the bundle was not tried: ${error.message}`);
  });
});

test('a path that only reads as the working directory still has no path in the hint', () => {
  inScratch(({ plugin }) => {
    fs.mkdirSync(plugin);
    const error = missing(path.join(plugin, '..', '.'));
    assert.match(error.message, /: run npm install --save-dev jsdom react react-dom in this directory$/);
  });
});

test('a plugin folder inside the working directory is named relative to it', () => {
  inScratch(({ plugin }) => {
    fs.mkdirSync(plugin);
    const error = missing(plugin);
    assert.equal(error.code, TESTKIT_ENVIRONMENT_ERROR);
    assert.equal(error.message, `testkit needs ${ABSENT} where the plugin is installed: cd hello-dsh && ${INSTALL}`);
  });
});

test('a plugin folder reached through a symlink is named by where it really is', () => {
  inScratch(({ base, plugin }) => {
    fs.mkdirSync(plugin);
    fs.symlinkSync(plugin, path.join(base, 'link-to-plugin'));
    const error = missing(path.join(base, 'link-to-plugin'));
    assert.equal(error.message, `testkit needs ${ABSENT} where the plugin is installed: cd hello-dsh && ${INSTALL}`);
  });
});

const WINDOWS = process.platform === 'win32';

test('a plugin folder whose name the shell would read is quoted the way this platform reads it', () => {
  inScratch(({ base }) => {
    const named = path.join(base, "my plugin's & $HOME");
    fs.mkdirSync(named);
    const quoted = WINDOWS ? `"my plugin's & $HOME"` : `'my plugin'\\''s & $HOME'`;
    const error = missing(named);
    assert.equal(error.message, `testkit needs ${ABSENT} where the plugin is installed: cd ${quoted} && ${INSTALL}`);
  });
});

test('a plugin folder whose name starts with a dash is not an option of cd', () => {
  inScratch(({ base }) => {
    const dashed = path.join(base, '-plugin');
    fs.mkdirSync(dashed);
    const error = missing(dashed);
    const shown = `.${path.sep}-plugin`;
    assert.equal(error.message, `testkit needs ${ABSENT} where the plugin is installed: cd ${shown} && ${INSTALL}`);
  });
});

test('each platform quotes what its own shell reads', () => {
  // A POSIX shell: single quotes, a backslash is an escape, so a Windows path is quoted.
  assert.equal(forShell('hello-dsh', 'linux'), 'hello-dsh');
  assert.equal(forShell("my plugin's & $HOME", 'darwin'), `'my plugin'\\''s & $HOME'`);
  assert.equal(forShell('C:\\Users\\me\\plugin', 'linux'), `'C:\\Users\\me\\plugin'`);
  // Windows: double quotes, and `\` and `:` are plain characters of a path.
  assert.equal(forShell('C:\\Users\\me\\plugin', 'win32'), 'C:\\Users\\me\\plugin');
  assert.equal(forShell('C:\\Users\\me\\my plugin', 'win32'), '"C:\\Users\\me\\my plugin"');
  assert.equal(forShell("C:\\Users\\me\\it's", 'win32'), `"C:\\Users\\me\\it's"`);
  assert.equal(forShell('hello-dsh', 'win32'), 'hello-dsh');
  // A tilde is quoted everywhere: a shell may read it as a home directory.
  assert.equal(forShell('C:\\Users\\RUNNER~1\\plugin', 'win32'), '"C:\\Users\\RUNNER~1\\plugin"');
  assert.equal(forShell('/tmp/a~b', 'linux'), `'/tmp/a~b'`);
});

test('a plugin folder outside the working directory is named by its absolute path', () => {
  inScratch(() => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-env-hint-other-'));
    try {
      // Quoted when the temporary folder itself has a character the shell reads,
      // as `RUNNER~1` does on a Windows runner.
      const error = missing(other);
      assert.equal(error.message, `testkit needs ${ABSENT} where the plugin is installed: cd ${forShell(path.resolve(other))} && ${INSTALL}`);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

test('only a missing test dependency makes the bundle untried', () => {
  assert.equal(
    mountFailureMessage(new Error('window is not defined')),
    'the installed bundle does not mount: window is not defined',
  );
  assert.equal(
    mountFailureMessage(new Error('cannot read properties of undefined')),
    'the installed bundle does not mount: cannot read properties of undefined',
  );
});
