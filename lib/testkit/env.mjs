/**
 * A DOM for a plugin bundle that was written for a DOM.
 *
 * The bundle is one file that runs in the renderer: it calls
 * `window.__ModuleLoader__.load({factory})` and expects React to already exist.
 * jsdom plus the real React gives us the same arrangement in Node, which is what
 * makes panel behaviour assertable in CI instead of by hand.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `code` on the error `requireFrom` raises. It lets a caller tell a missing
 * test dependency from a defect in the bundle under test.
 */
export const TESTKIT_ENVIRONMENT_ERROR = 'DSH_PLUGIN_TOOLKIT_TESTKIT_ENVIRONMENT';

/** The real path of a directory, or the resolved path when it does not exist. */
function realDirectory(directory) {
  try {
    return fs.realpathSync(directory);
  } catch {
    return path.resolve(directory);
  }
}

/**
 * A path as the shell of `platform` reads it: as is when every character is
 * plain, and quoted otherwise. A POSIX shell takes single quotes and reads a
 * backslash, so a Windows path is quoted there; cmd and PowerShell take double
 * quotes and read `\` and `:` as plain characters. Readable paths stay as they
 * are on every platform.
 */
export function forShell(value, platform = process.platform) {
  const windows = platform === 'win32';
  const plain = windows ? /^[\p{L}\p{N}_/.\\:-]+$/u : /^[\p{L}\p{N}_/.-]+$/u;
  if (plain.test(value)) return value;
  return windows ? `"${value.replace(/"/gu, '""')}"` : `'${value.replace(/'/gu, `'\\''`)}'`;
}

/**
 * The install command for a dependency the plugin folder lacks, written for the
 * terminal the user is in: no path when the plugin folder is the working
 * directory, and a path relative to it when that stays inside it.
 */
function installHint(name, folder) {
  const install = 'npm install --save-dev jsdom react react-dom';
  const here = realDirectory(process.cwd());
  const target = realDirectory(folder);
  if (target === here) {
    return `testkit needs ${name} where the plugin is installed: run ${install} in this directory`;
  }
  const relative = path.relative(here, target);
  const inside = relative !== '' && relative.startsWith('..') === false;
  // A relative path that starts with "-" would be read as an option of `cd`.
  const shown = inside ? (relative.startsWith('-') ? `.${path.sep}${relative}` : relative) : path.resolve(folder);
  return `testkit needs ${name} where the plugin is installed: cd ${forShell(shown)} && ${install}`;
}

/**
 * Resolve a dependency the way the *plugin under test* would.
 *
 * `npx dsh-plugin-toolkit verify` installs the tool in npx's own cache, so a
 * bare `import('jsdom')` looks there and not in the project that declared it.
 * The plugin folder is the authority on what is installed.
 */
export function requireFrom(name, resolveFrom) {
  const anchors = [resolveFrom, process.cwd(), path.dirname(fileURLToPath(import.meta.url))]
    .filter((anchor) => typeof anchor === 'string' && anchor !== '');
  for (const anchor of anchors) {
    try {
      return createRequire(path.join(anchor, 'noop.js'))(name);
    } catch {
      // Try the next place a dependency could legitimately live.
    }
  }
  const error = new Error(installHint(name, anchors[0]));
  error.code = TESTKIT_ENVIRONMENT_ERROR;
  throw error;
}

export function createDom({ html = '<!doctype html><html><body><div id="root"></div></body></html>', resolveFrom } = {}) {
  const { JSDOM, VirtualConsole } = requireFrom('jsdom', resolveFrom);
  // jsdom's CSS parser predates nesting and `:has()`, so it complains about
  // stylesheets it cannot parse. That is a jsdom limit, not a panel bug.
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => {
    if (/Could not parse CSS stylesheet/.test(error.message) === true) return;
    console.error(error.message);
  });
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true, virtualConsole });
  return { dom, window: dom.window, document: dom.window.document };
}

/**
 * Installs the globals a renderer-side bundle reaches for. `previous` is
 * returned so a test file can put the process back the way it found it.
 */
export function installGlobals(window, document) {
  const names = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const previous = new Map();
  const define = (name, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    previous.set(name, descriptor);
    // Node 24 ships `navigator` as a getter; assigning to it throws, so the
    // global is replaced with defineProperty and put back the same way.
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: descriptor?.enumerable ?? true });
  };
  for (const name of names) {
    const value = name === 'window' ? window : window[name];
    if (value === undefined) continue;
    define(name, value);
  }
  define('self', window);
  // React 19 only runs effects through act() when it is told it is in a test.
  const previousAct = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  previous.set('IS_REACT_ACT_ENVIRONMENT', previousAct);
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  return () => {
    for (const [name, descriptor] of previous) {
      if (descriptor === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, descriptor);
    }
  };
}
