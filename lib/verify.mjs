/**
 * `doctor` reads the repository. Users install the tarball.
 *
 * `verify` closes that gap: pack it, install the tarball into a throwaway
 * directory, then mount the bundle *from the installed copy*. The failures this
 * catches — a `files` list that omits the entry, a patch file that is not
 * shipped, a bundle that only works next to its source — are the ones the
 * working copy cannot prove.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  clientEntryCandidates,
  doctor,
  declaredPaths,
  exportTarget,
  misleadingFilesEntry,
  missingDeclaredPaths,
  rootEntry,
  tarballHoldsOnlyAlwaysIncluded,
} from './doctor.mjs';
import { resolveEntry } from './dev.mjs';
import { resolvePath } from './paths.mjs';
import { run } from './exec.mjs';
import { TESTKIT_ENVIRONMENT_ERROR } from './testkit/env.mjs';

/**
 * What to say when the mount stage throws. A defect in the bundle is the usual
 * cause. The other one is a dependency the testkit itself needs and did not
 * find: then the bundle was never loaded, and calling it "does not mount" sends
 * the user to look at the bundle for a problem that is in the plugin folder.
 */
export function mountFailureMessage(error) {
  if (error?.code === TESTKIT_ENVIRONMENT_ERROR) return `the bundle was not tried: ${error.message}`;
  return `the installed bundle does not mount: ${error.message}`;
}

/** A document as `npm pack --json` describes one tarball. */
function isPackDocument(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.filename === 'string' &&
    Array.isArray(value.files)
  );
}

/**
 * The offset just past the JSON value that starts at `start`, or -1 when the
 * brackets do not balance. Lifecycle output can follow or precede npm's answer,
 * so the caller cannot assume stdout ends with the document. Strings are
 * skipped so a `]` printed by the hook does not end the real answer early.
 */
function jsonEnd(text, start) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString === true) {
      if (escaped === true) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '[' || char === '{') {
      stack.push(char);
    } else if (char === ']' || char === '}') {
      if (stack.pop() !== (char === ']' ? '[' : '{')) return -1;
      if (stack.length === 0) return index + 1;
    }
  }
  return -1;
}

/**
 * The pack-shaped document that starts at one of `starts`, trying the last
 * candidate first, or null when none of them is npm's answer.
 */
function packDocumentFrom(text, starts) {
  for (let index = starts.length - 1; index >= 0; index -= 1) {
    const start = starts[index];
    const end = jsonEnd(text, start);
    if (end === -1) continue;
    let parsed;
    try {
      parsed = JSON.parse(text.slice(start, end));
    } catch {
      continue;
    }
    if (Array.isArray(parsed) === true) {
      if (parsed.length > 0 && parsed.every(isPackDocument) === true) return parsed;
      continue;
    }
    if (isPackDocument(parsed) === true) return [parsed];
  }
  return null;
}

/**
 * Every line where a JSON value could start, ignoring brackets inside the
 * compact document npm writes on one line.
 */
function lineStarts(text) {
  const starts = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    const leading = line.length - line.trimStart().length;
    const first = line[leading];
    if (first === '[' || first === '{') starts.push(offset + leading);
    offset += line.length + 1;
  }
  return starts;
}

/**
 * Read npm's `--json` answer even when `prepack` wrote to stdout first.
 *
 * A scaffold whose build prints `building panel` makes `npm pack --json` emit
 * that line before the JSON array, so treating all of stdout as one document
 * failed with `Unexpected token 'b'` and `verify` exited 1 at `pack` on a
 * package that had shipped correctly. npm runs the hook before writing its
 * answer, so try candidates from the end. Only a pack-shaped document counts: a
 * hook is free to print JSON of its own, and it must not be mistaken for the
 * tarball npm just built.
 *
 * Normally the answer begins a line, which keeps the bracket search out of JSON
 * string values. A hook may also write with `process.stdout.write` and no
 * newline, leaving npm's `[` in the middle of a line; only then fall back to
 * every bracket in the stream.
 */
export function parsePackOutput(output) {
  const text = String(output ?? '');
  const fromLines = packDocumentFrom(text, lineStarts(text));
  if (fromLines !== null) return fromLines;

  const anywhere = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '[' || char === '{') anywhere.push(index);
  }
  const fromAnywhere = packDocumentFrom(text, anywhere);
  if (fromAnywhere !== null) return fromAnywhere;

  // No shaped document was found. Parse the whole answer anyway so npm's own
  // error, rather than this scanner's silence, reaches the failure line.
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) === true ? parsed : [parsed];
}

/**
 * Pack exactly once, and report the files npm put in *that* tarball.
 *
 * `prepack` is arbitrary user code. Running a dry run first would execute it
 * twice, and the second invocation can see a tree the first one changed: a hook
 * that deletes `client.js` when it already exists would pass the dry run with a
 * panel and then build the tarball without one. The archive described here is
 * the one the install step below receives, so its file list is the only one
 * `verify` may judge.
 */
function packTarball(dir, destination) {
  const output = run('npm', ['pack', '--pack-destination', destination, '--json'], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [document] = parsePackOutput(output);
  return {
    tarball: path.join(destination, document.filename),
    files: (document.files ?? []).map((entry) => entry.path),
    size: document.size,
  };
}

/**
 * What cordis hands a plugin that declares no `inject`: every undeclared
 * property read throws. A plain `{}` hides the bug this is looking for.
 */
// cordis itself is present on every context — `ctx.inject`, `ctx.on`,
// `ctx.effect` and the logger. What can be absent is the *services*.
function cordisApi() {
  const noop = () => () => {};
  const base = {
    inject: (list, callback) => {
      // A declared service may still be absent when apply runs: record nothing,
      // call nothing. That is exactly what the host does before a service mounts.
      void list;
      void callback;
      return () => {};
    },
    on: noop,
    effect: noop,
    logger: () => {},
    get: () => undefined,
    set: () => {},
    provide: noop,
    reflect: { get: () => undefined, set: () => {}, provide: noop },
  };
  return base;
}

/** A context whose services have not mounted yet; reading one gives undefined. */
function absentContext() {
  return cordisApi();
}

/** A context that also enforces cordis's rule: an undeclared read throws. */
function undeclaredContext() {
  const base = cordisApi();
  return new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key === 'symbol') return undefined;
      throw new Error(`cannot get property "${String(key)}" without inject`);
    },
  });
}

/**
 * A rejected `apply()` is not required to reject with an Error. Reading
 * `.message` off a string (or `null`) either reports `undefined` or throws a
 * second TypeError inside the handler, which hides the plugin's own reason.
 */
function failureText(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * A declared path can be a pattern: `exports["./locale/*.json"]` names a folder
 * of files, and `npm pack` lists the files it actually shipped. Exact set
 * membership would report a correctly packed plugin as broken — which it did,
 * on this repository's own neighbour.
 */
function shipsPath(shipped, target) {
  if (target.includes('*') === false) return shipped.has(target);
  const [head, tail] = target.split('*');
  const suffix = tail ?? '';
  for (const file of shipped) {
    if (file.startsWith(head) === true && file.endsWith(suffix) === true) return true;
  }
  return false;
}

/**
 * `doctor`'s files-list check reads the manifest. When the bundle patch is the
 * path it says the tarball would omit, verify should confirm that against npm's
 * own file list instead: the pack stage names the missing patch rather than
 * stopping on the manifest alone. Any other manifest failure still stops first.
 */
function defersPatchToPack(report) {
  const patch = report.manifest.dsh?.bundle?.patch;
  if (typeof patch !== 'string') return false;
  const target = patch.replace(/^\.\//u, '');
  if (target === '' || target === '.') return false;
  return (
    report.failures.length > 0 &&
    report.failures.every((failure) => failure.check === 'files list') &&
    missingDeclaredPaths(report.manifest).includes(target)
  );
}

/**
 * Whether a declared path is absent, so a `prepack` hook may still write it.
 *
 * Only `ENOENT`/`ENOTDIR` count: a path that stats as a directory, or that
 * exists but cannot be read, is already the wrong thing and no hook can repair
 * it by creating a file over it without deleting what is there first.
 */
function declaredPathAbsent(dir, target) {
  if (typeof target !== 'string' || target === '') return false;
  try {
    fs.statSync(path.join(dir, target));
    return false;
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
  }
}

/**
 * Whether a `client declaration` failure names a file `prepack` could create.
 *
 * `checkClientDeclaration` reports several defects under one check name. An
 * absent `exports["./client"]` file is the one a `prepack` hook may build, so
 * that check waits for the pack. The manifest defects — a platform other than
 * `web`, no `exports["./client"]` for the host to serve, or a bundle shipped
 * without the `dsh.client` declaration that makes the host serve it — are
 * already decided. So is a path that exists as a directory or cannot be read:
 * the hook cannot make it a regular file. Those stop at `doctor`; otherwise
 * verify would run arbitrary build code before reporting an error it already
 * knows.
 */
function clientDeclarationMayBeGenerated(manifest, dir) {
  const client = manifest.dsh?.client;
  if (client === undefined || client === null) return false;
  if (client.platform !== undefined && client.platform !== 'web') return false;
  const exported = manifest.exports;
  const subpath = typeof exported === 'string' ? undefined : exportTarget(exported?.['./client']);
  return typeof subpath === 'string' && declaredPathAbsent(dir, subpath);
}

/**
 * Whether every failure `doctor` found is about a file `prepack` could still
 * generate.
 *
 * `doctor` reads the working copy; `npm pack` runs `prepack` first and reads
 * what that hook wrote. A package that builds `client.js` in `prepack` is
 * therefore complete in the tarball and incomplete in the folder before the
 * pack. Asking doctor before packing rejected exactly that package, so an
 * absent file check waits until after `npm pack` has run and doctor reads the
 * folder npm is about to pack.
 *
 * A path that is already a directory (or is unreadable) is not a file a hook
 * can generate; waiting for the pack reported a misleading "tarball does not
 * contain the directory" instead of doctor's sentence. Those stop at `doctor`,
 * which is also where a `files` list that omits a path already on disk stops:
 * no hook can put that declaration back. A `files list` failure with no missing
 * path (there is no `files` list at all) is a manifest bug too, and an empty
 * missing list must not count as "every absent path can be generated".
 */
function defersSourceChecksToPack(report, root) {
  if (report.failures.length === 0) return false;
  if (defersPatchToPack(report)) return true;
  const missing = missingDeclaredPaths(report.manifest, root);
  const absent = (target) => declaredPathAbsent(root, target);
  return report.failures.every((failure) => {
    if (failure.check === 'patch file') {
      return absent(report.manifest.dsh?.bundle?.patch);
    }
    if (failure.check === 'client entry') {
      const entries = clientEntryCandidates(report.manifest);
      return entries.length > 0 && entries.every((entry) => absent(entry));
    }
    if (failure.check === 'client declaration') return clientDeclarationMayBeGenerated(report.manifest, root);
    if (failure.check !== 'files list') return false;
    return missing.length > 0 && missing.every(absent);
  });
}

export async function verify({ dir, mount = true }) {
  const root = resolvePath(dir);
  const report = doctor(root);
  if (report.failures.length > 0 && defersSourceChecksToPack(report, root) === false) {
    return { ok: false, stage: 'doctor', failures: report.failures, files: [] };
  }
  const failures = [];

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-verify-'));
  try {
    // One pack. The dry run that used to precede it was a second `prepack`
    // invocation, and the tarball was built from a tree that hook had already
    // changed. This archive is the exact one handed to `npm install` below.
    let packed;
    try {
      packed = packTarball(root, scratch);
    } catch (error) {
      return {
        ok: false,
        stage: 'pack',
        failures: [{ check: 'pack', message: `npm pack failed: ${String(error.stderr ?? error.message).trim().split('\n').slice(-1)[0]}` }],
        files: [],
      };
    }

    // Everything package.json points at has to be inside the tarball, or the
    // installed plugin is missing its own code.
    const shipped = new Set(packed.files);
    for (const target of declaredPaths(report.manifest)) {
      if (shipsPath(shipped, target) === false) {
        failures.push({
          check: 'pack',
          message: `the tarball does not contain ${target}, so the installed plugin would be missing it`,
        });
      }
    }
    // The client bundle is usually found by convention (`client.js`), so it is
    // not in `declaredPaths` — but it still has to be in the tarball.
    const repoEntry = resolveEntry(root, report.manifest);
    if (repoEntry !== null) {
      const relative = path.relative(root, repoEntry).split(path.sep).join('/');
      if (shipsPath(shipped, relative) === false) {
        failures.push({
          check: 'pack',
          message: `the tarball does not contain ${relative}, so the installed plugin has no panel`,
        });
      }
    }

    // A real tarball is where a Node 18 user meets a bare `"./"`: `doctor`
    // judges the entry by the npm 9+ rules and passes, then npm 8 packs only
    // what it always includes. The entry is named as the cause only when
    // nothing else was packed, so an ignore rule that dropped one file is not
    // blamed on it.
    const misleading = misleadingFilesEntry(report.manifest);
    if (failures.length > 0 && misleading !== null && tarballHoldsOnlyAlwaysIncluded(packed.files, report.manifest)) {
      failures.push({
        check: 'pack',
        message: `the files entry ${JSON.stringify(misleading.entry)} does not mean "everything in the folder"; ${misleading.reason}, so list the files explicitly or use "**/*"`,
      });
    }

    if (failures.length > 0) return { ok: false, stage: 'pack', failures, files: packed.files };
    // `prepack` has now run, so whatever it generates is on disk. Ask every
    // source check again, even when the first pass was clean: `prepack` can also
    // make a previously passing package worse, for example by writing a
    // `client.js` that no `dsh.client` declaration serves. Reading the folder
    // after the pack is the only way to judge what was actually shipped.
    const checked = doctor(root);
    if (checked.failures.length > 0) {
      return { ok: false, stage: 'doctor', failures: checked.failures, files: packed.files };
    }

    return await inspectScratch({ dir: root, mount, report: checked, packed, scratch });
  } finally {
    // Verify runs repeatedly in CI; leaving a full install tree behind each
    // time fills the runner's disk. Remove it whether the run passed or failed.
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Import the installed package exactly as the loader does: `import(name)` from
 * a module that sits beside the installed copy. Resolving the bare specifier
 * here, rather than reading `main` or `exports["."]` ourselves, means Node's
 * own rules decide whether the root is importable. That is what catches an
 * `exports` map with no `.` entry: Node ignores `main` once `exports` exists,
 * so the bare import fails with ERR_PACKAGE_PATH_NOT_EXPORTED while the file
 * `main` names is still present.
 */
async function importInstalledRoot(name, scratch) {
  const { pathToFileURL } = await import('node:url');
  const probe = path.join(scratch, 'install', 'verify-root.mjs');
  fs.writeFileSync(probe, `export default await import(${JSON.stringify(name)});\n`);
  const loaded = await import(pathToFileURL(probe).href);
  return loaded.default;
}

/**
 * The part of `verify` that needs the installed copy. It runs inside the
 * scratch directory's try/finally, so every stage here is cleaned up whether
 * it succeeds or fails.
 */
async function inspectScratch({ dir, mount, report, packed, scratch }) {
  let installed;
  try {
    run('npm', ['install', packed.tarball, '--prefix', path.join(scratch, 'install'), '--no-save', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: scratch,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    installed = path.join(scratch, 'install', 'node_modules', report.manifest.name);
  } catch (error) {
    return {
      ok: false,
      stage: 'install',
      failures: [{ check: 'install', message: `installing the tarball failed: ${String(error.stderr ?? error.message).trim().split('\n').slice(-1)[0]}` }],
      files: packed.files,
    };
  }

  if (fs.existsSync(installed) === false) {
    return {
      ok: false,
      stage: 'install',
      failures: [{ check: 'install', message: `the tarball installed no package at ${report.manifest.name}` }],
      files: packed.files,
    };
  }

  // The tarball's own file list caught an omission before install, but the copy
  // npm unpacked is what the loader will actually read. Judge that copy too: a
  // prepack hook (or an ignore file) can still leave the installed package
  // without the patch, the client bundle or the root it declared. `installed`
  // mode skips the `files` allowlist, because by now only the unpacked files
  // matter.
  const unpacked = doctor(installed, { installed: true });
  if (unpacked.failures.length > 0) {
    return { ok: false, stage: 'install', failures: unpacked.failures, files: packed.files, installed };
  }

  // The loader starts the host half by importing the bare package name. Doing
  // the same import here is the only way to know the row will have an apply —
  // 0.8.0 shipped a package whose root export was the CLI, installed cleanly,
  // and mounted nothing.
  //
  // Importing the file `main` names would be a different question. Node ignores
  // `main` as soon as a package has an `exports` map, so a map with no `.` entry
  // fails `import(name)` with ERR_PACKAGE_PATH_NOT_EXPORTED even when `main`
  // points at a working module. The probe module below lives beside the
  // installed package, so the bare specifier is resolved by the same algorithm
  // the loader uses, not by the toolkit's own location.
  const rootFile = rootEntry(report.manifest);
  const declaredRoot =
    (report.manifest.exports !== undefined && report.manifest.exports !== null) ||
    typeof report.manifest.main === 'string';
  let hostFace = null;
  // A bundle that inserts a subpath plugin and declares no root at all needs no
  // root module, so there is nothing to import. The success line must not claim
  // it imported a host half that was skipped.
  let hostImported = false;
  if (declaredRoot === true) {
    let loaded;
    try {
      loaded = await importInstalledRoot(report.manifest.name, scratch);
    } catch (error) {
      if (error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
        return {
          ok: false,
          stage: 'install',
          failures: [{
            check: 'root export',
            message: 'the installed package has no exports["."], so importing its bare name fails with ERR_PACKAGE_PATH_NOT_EXPORTED; add a "." entry that names the module exporting apply',
          }],
          files: packed.files,
        };
      }
      return {
        ok: false,
        stage: 'install',
        failures: [{ check: 'root export', message: `the installed ${rootFile ?? report.manifest.name} does not import: ${error.message}` }],
        files: packed.files,
      };
    }
    hostFace = loaded;
    hostImported = true;
    if (typeof loaded.apply !== 'function') {
      return {
        ok: false,
        stage: 'install',
        failures: [{ check: 'root export', message: `the installed ${rootFile ?? report.manifest.name} exports no apply, so the loader's row mounts nothing` }],
        files: packed.files,
      };
    }
  }

  // A host face that reads a service it never declared does not get undefined
  // back: cordis throws "cannot get property ... without inject", the row fails,
  // and the plugin manager shows one red dot. This cost a real user several
  // restarts, so the activation itself is checked, not just the import.
  if (hostFace !== null) {
    try {
      // An `async apply()` rejects after the call returns, so a bare call here
      // used to print the success line and then take the whole CLI down with an
      // unhandled rejection. Awaiting puts a rejecting host half in the same
      // `host apply` failure path as a synchronous throw.
      await hostFace.apply(undeclaredContext());
    } catch (error) {
      return {
        ok: false,
        stage: 'install',
        failures: [{
          check: 'host apply',
          message: `apply() throws when a service it never declared is read, which fails the row (a rejecting async apply is awaited the same way): ${failureText(error)}`,
        }],
        files: packed.files,
      };
    }
  }

  // `--no-mount` skips the DOM, not the install: the host half is the half
  // that silently fails, and importing it needs nothing but Node.
  if (mount === false) {
    return { ok: true, stage: 'pack', failures: [], files: packed.files, size: packed.size, hostImported };
  }

  // Same convention the host uses: dsh.client.entry, then client.js.
  const entryFile = resolveEntry(installed, report.manifest);
  if (entryFile !== null) {
    if (fs.existsSync(entryFile) === false) {
      return {
        ok: false,
        stage: 'install',
        failures: [{ check: 'install', message: `the installed copy has no ${path.basename(entryFile)}` }],
        files: packed.files,
      };
    }
    try {
      const { mountClient } = await import('./testkit/index.mjs');
      // Resolve jsdom/React from the plugin's own folder: `verify` may be
      // running out of npx's cache, whose dependencies are not the panel's.
      const panel = await mountClient({ file: entryFile, resolveFrom: dir });
      const text = panel.text();
      // The web boot calls the module's apply() before every service exists. An
      // exception there fails the whole boot and takes the other plugins down
      // with it, so check the face and the bare-context call here.
      const { loadBundle } = await import('./testkit/index.mjs');
      const face = loadBundle(entryFile);
      const faceProblems = [];
      if (Array.isArray(face.inject) === false) {
        faceProblems.push('the client module declares no inject list, so the loader calls apply() before its services exist');
      }
      try {
        // An async client `apply()` rejects after the call returns, exactly like
        // the host half. Awaiting it here keeps a late rejection inside this
        // probe instead of letting it kill the process after the success line.
        await face.apply(absentContext());
      } catch (error) {
        faceProblems.push(`apply() throws when the services are absent, which fails the web boot (a rejecting async apply is awaited the same way): ${failureText(error)}`);
      }
      await panel.unmount();
      if (faceProblems.length > 0) {
        return {
          ok: false,
          stage: 'mount',
          failures: faceProblems.map((message) => ({ check: 'boot', message })),
          files: packed.files,
          installed,
        };
      }
      return {
        ok: true,
        stage: 'mount',
        failures: [],
        files: packed.files,
        size: packed.size,
        installed,
        text,
        hostImported,
      };
    } catch (error) {
      return {
        ok: false,
        stage: 'mount',
        failures: [{ check: 'mount', message: mountFailureMessage(error) }],
        files: packed.files,
        installed,
      };
    }
  }

  return { ok: true, stage: 'install', failures: [], files: packed.files, size: packed.size, installed, hostImported };
}

/**
 * Packed paths that never belong in a published plugin. `verify` is the only
 * check that sees the real tarball, and `doctor` does not report these: a
 * `files` list that ships `test/` or `.github/` still installs fine, it just
 * makes the package bigger and publishes what was meant to stay in the
 * repository. The list is short on purpose, because the line is a notice and
 * not a failure: a wrong `ok` costs a user a broken install, a missed notice
 * costs nothing.
 */
const NON_RUNTIME_PATHS = [
  /^\.github\//,
  /^(?:test|tests|__tests__|coverage)\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
];

/** The packed paths that look like they were not meant to ship, in pack order. */
export function nonRuntimeFiles(files) {
  return files.filter((file) => NON_RUNTIME_PATHS.some((pattern) => pattern.test(file)));
}
