/**
 * Two `files` mistakes that install fine or read wrong: `"."` or `"./"` on
 * their own, which npm 8 treats as an empty list, and a list that also ships
 * `test/` or `.github/`. The first is a `doctor` failure that has to say why
 * the entry loses files; the second is a notice `verify` prints after its `ok`
 * line and does not fail, because the package still installs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { run } from '../lib/cli.mjs';
import { checkFilesList, misleadingFilesEntry, tarballHoldsOnlyAlwaysIncluded } from '../lib/doctor.mjs';
import { init } from '../lib/init.mjs';
import { nonRuntimeFiles } from '../lib/verify.mjs';

/** stdout and stderr kept apart, so a line on the wrong stream fails a test. */
function streams() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    log: (line) => out.push(String(line)),
    error: (line) => err.push(String(line)),
  };
}

/** The scaffold with its `files` list replaced. */
function scaffold(files) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-files-hygiene-')), 'plugin');
  init({ dir, name: 'files-hygiene', title: 'Files hygiene' });
  const manifestPath = path.join(dir, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files = files;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return dir;
}

const MISSING = 'files does not ship client.js, which package.json points at, so the installed plugin would be missing its own code';
const FIX = 'so list the files explicitly or use "**/*"';
const WHY_DOT = `; "." on its own matches nothing in npm 8 through 11, ${FIX}`;
const WHY_DOT_SLASH = `; "./" matches nothing in npm 8, the npm of Node 18, and only means everything from npm 9 on, ${FIX}`;
const panel = { main: 'index.js', exports: { '.': './index.js', './client': './client.js' } };

test('a bare "." in files explains why the declared files are missing', () => {
  assert.equal(checkFilesList({ ...panel, files: ['.'] }), `${MISSING}${WHY_DOT}`);
});

test('a bare "./" explains itself with the npm 8 limit, and "." wins when both are listed', () => {
  assert.equal(checkFilesList({ ...panel, files: ['./'] }), `${MISSING}${WHY_DOT_SLASH}`);
  assert.equal(checkFilesList({ ...panel, files: ['./', '.'] }), `${MISSING}${WHY_DOT}`);
});

test('a list without such an entry keeps the exact missing-file line', () => {
  assert.equal(checkFilesList({ ...panel, files: ['index.js'] }), MISSING);
});

test('a bare "." next to a complete list is not a failure', () => {
  assert.equal(checkFilesList({ ...panel, files: ['.', 'index.js', 'client.js'] }), null);
});

test('only paths that never run are named, and in pack order', () => {
  const packed = [
    'README.md',
    'client.js',
    'coverage/lcov.info',
    // A docs folder is shipped on purpose by many packages, so it is not named.
    'docs/internal-notes.md',
    'index.js',
    'latest/x.js',
    'my.test_utils.js',
    'src/panel.js',
    'src/panel.spec.ts',
    'test/panel.test.mjs',
    'testimony.js',
    'tests/a.js',
    '__tests__/b.js',
    '.github/workflows/ci.yml',
  ];
  assert.deepEqual(nonRuntimeFiles(packed), [
    'coverage/lcov.info',
    'src/panel.spec.ts',
    'test/panel.test.mjs',
    'tests/a.js',
    '__tests__/b.js',
    '.github/workflows/ci.yml',
  ]);
});

test('verify passes a plugin that ships its tests: ok on stdout, the notice on stderr', async () => {
  const dir = scaffold(['index.js', 'client.js', 'cordis.patch.yml', 'README.md', 'test', '.github']);
  const io = streams();
  const code = await run(['verify', dir, '--no-mount'], io);
  assert.equal(code, 0, [...io.out, ...io.err].join('\n'));
  assert.deepEqual(io.out.filter((line) => line.startsWith('ok  packed ')).length, 1);
  assert.deepEqual(io.out.filter((line) => line.includes('also packed')), []);
  assert.deepEqual(io.err, [
    '  ! also packed: .github/workflows/ci.yml, test/panel.test.mjs — if these are not meant to ship, remove them from "files" in package.json',
  ]);
});

test('the scaffold leaves stderr free of the notice', async () => {
  const dir = scaffold(['index.js', 'client.js', 'cordis.patch.yml', 'README.md']);
  const io = streams();
  assert.equal(await run(['verify', dir, '--no-mount'], io), 0, [...io.out, ...io.err].join('\n'));
  assert.ok(io.out.some((line) => line.startsWith('ok  packed ')));
  assert.deepEqual(io.err.filter((line) => line.includes('also packed')), []);
});

test('doctor names the reason for a bare "." through the shipped CLI', async () => {
  const dir = scaffold(['.']);
  const io = streams();
  assert.equal(await run(['doctor', dir], io), 1, [...io.out, ...io.err].join('\n'));
  const line = [...io.out, ...io.err].find((item) => item.includes('files list:'));
  assert.match(line, /^  ✗ files list: files does not ship client\.js, cordis\.patch\.yml, which package\.json points at, so the installed plugin would be missing its own code; "\." on its own matches nothing in npm 8 through 11, so list the files explicitly or use "\*\*\/\*"$/);
});

test('a bare "." and a bare "./" are named only as the reason for a tarball npm emptied', () => {
  const manifest = { main: 'index.js', files: ['./'] };
  assert.equal(misleadingFilesEntry(manifest).entry, './');
  assert.equal(misleadingFilesEntry({ ...manifest, files: ['.', './'] }).entry, '.');
  assert.equal(misleadingFilesEntry({ ...manifest, files: ['index.js'] }), null);
  assert.equal(misleadingFilesEntry({ main: 'index.js' }), null);
  // Only what npm always includes: the entry contributed nothing.
  assert.equal(tarballHoldsOnlyAlwaysIncluded(['README.md', 'index.js', 'package.json'], manifest), true);
  // One file from the entry shipped, so a missing file has another cause.
  assert.equal(tarballHoldsOnlyAlwaysIncluded(['README.md', 'index.js', 'package.json', 'cordis.patch.yml'], manifest), false);
  assert.equal(tarballHoldsOnlyAlwaysIncluded([], manifest), false);
});

test('verify names a bare "." at the pack stage, where the real tarball shows it', async () => {
  const dir = scaffold(['.']);
  const io = streams();
  assert.equal(await run(['verify', dir, '--no-mount'], io), 1, [...io.out, ...io.err].join('\n'));
  const lines = [...io.out, ...io.err];
  assert.ok(lines.some((line) => /✗ pack: the tarball does not contain client\.js/.test(line)), lines.join('\n'));
  assert.ok(
    lines.includes(
      '  ✗ pack: the files entry "." does not mean "everything in the folder"; "." on its own matches nothing in npm 8 through 11, so list the files explicitly or use "**/*"',
    ),
    lines.join('\n'),
  );
});

test('a bare "./" passes doctor on the npm 9+ rules; the npm 8 case is met in verify', async () => {
  // On npm 8 the same list packs nothing. That user meets the loss in the pack
  // stage of `verify`, on a machine where npm really emptied the tarball.
  const dir = scaffold(['./']);
  const io = streams();
  assert.equal(await run(['doctor', dir], io), 0, [...io.out, ...io.err].join('\n'));
  assert.deepEqual(io.err, []);
});
