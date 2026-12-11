/**
 * A reproducible throughput measurement for `audit --remote --from`.
 *
 * Wall clock against GitHub depends on DNS, TLS, the CDN and the host's
 * connection, so a single "twice as fast" number measured once cannot be
 * reproduced. This harness serves the same read-only API responses from memory
 * with a fixed latency on every request: the only variable left is how the
 * batch schedules those reads. `--jobs 1` reproduces the old one-at-a-time
 * loop, while the default run shows what the same list costs when
 * DEFAULT_JOBS repositories are in flight.
 *
 * The default list is the first eight entries of the 3 November install-failure
 * audit, so the measurement names real repositories instead of `demo/one`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_JOBS, auditRemoteTargets, parseRemoteList } from './audit.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** The checked-in install-failure list the README measures. */
export const BENCHMARK_TARGETS = [
  '610la/dsh-notification-center',
  'Anionex/dsh-vision-toolkit',
  'ChongCyrus/Vibe-Mathematics',
  'CrazyShout/dsh-ssh-remote',
  'Ebony-Vinyl/dsh-our-free-model',
  'FSMargoo/dsh-at-file',
  'FylarOpen/dsh-fylar-office-editor',
  'GraySilver/dsh-evolve-modes',
];
/** Label used when the benchmark uses its built-in eight-repository list. */
export const BENCHMARK_LIST = '(built-in list: first eight of the 3 November audit)';
/** The first N named repositories from that list. */
export const BENCHMARK_LIMIT = 8;
/** Delay every fake GitHub response by this much, so the run is comparable. */
export const BENCHMARK_LATENCY_MS = 500;

// A clean repository that builds before it packs: the file-level checks are
// skipped, which keeps each read to exactly two requests (package.json and
// README.md) and makes the per-repository cost easy to reason about.
const MANIFEST = {
  name: 'benchmark-plugin',
  version: '1.2.3',
  main: 'index.js',
  scripts: { prepack: 'node build.mjs' },
  engines: { dsh: '>=0.2.0' },
  dsh: { bundle: { patch: 'cordis.patch.yml' }, client: { platform: 'web' } },
  exports: { '.': './index.js', './client': './client.js' },
  files: ['index.js', 'client.js', 'cordis.patch.yml', 'README.md'],
};

const FILES = {
  'package.json': JSON.stringify(MANIFEST),
  'README.md': '# benchmark-plugin\n\n## Requirements\n\nRequires dsh >=0.2.0.\n',
};

/** Read the named list, first `limit` entries, using the same parser `--from` uses. */
export function readBenchmarkTargets({
  list = BENCHMARK_TARGETS,
  limit = BENCHMARK_LIMIT,
  readFile = fs.readFileSync,
} = {}) {
  const targets = Array.isArray(list)
    ? list.slice(0, limit)
    : parseRemoteList(readFile(list, 'utf8'), list).slice(0, limit);
  if (targets.length === 0) throw new Error(`${Array.isArray(list) ? BENCHMARK_LIST : list} does not contain any owner/repo entries to measure`);
  return targets;
}

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

/**
 * A stand-in for the GitHub contents API. Every answer waits `latencyMs`, so
 * the measured wall clock is the batch's scheduling plus a fixed cost per
 * request, not the network's mood.
 */
export function createLatencyFetch({
  latencyMs = BENCHMARK_LATENCY_MS,
  files = FILES,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  return async (url) => {
    const match = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/contents\/([^?]+)/u.exec(String(url));
    if (latencyMs > 0) await sleep(latencyMs);
    if (match === null) return response(404, { message: 'Not Found' });
    const file = decodeURIComponent(match[3]);
    if (Object.prototype.hasOwnProperty.call(files, file) === false) {
      return response(404, { message: 'Not Found' });
    }
    return response(200, {
      encoding: 'base64',
      content: Buffer.from(files[file], 'utf8').toString('base64'),
    });
  };
}

const SILENT = { log() {}, error() {} };

/**
 * Count the work an audit asks the fake GitHub to do. `active` is a request
 * that has started and not answered; `maxInFlight` is the concurrency the
 * audit actually reached, not the width it was given. Unlike wall clock, these
 * counters do not change when the machine is slow or loaded.
 */
function countRequests(fetchImpl) {
  let active = 0;
  let maxInFlight = 0;
  let requests = 0;
  return {
    fetchImpl: async (url) => {
      requests += 1;
      active += 1;
      maxInFlight = Math.max(maxInFlight, active);
      try {
        return await fetchImpl(url);
      } finally {
        active -= 1;
      }
    },
    stats: () => ({ requests, maxInFlight }),
  };
}

/**
 * Time one audit of the whole list at a fixed width, and count the requests
 * and the concurrency it actually used. The timing is context; the counters
 * are the invariant a benchmark can assert on any machine.
 */
export async function measureAuditList({
  targets,
  jobs = DEFAULT_JOBS,
  latencyMs = BENCHMARK_LATENCY_MS,
  fetchImpl = createLatencyFetch({ latencyMs }),
  io = SILENT,
  now = () => performance.now(),
} = {}) {
  if (Array.isArray(targets) === false || targets.length === 0) {
    throw new Error('measureAuditList needs at least one target');
  }
  const counted = countRequests(fetchImpl);
  const started = now();
  const result = await auditRemoteTargets(targets.join(','), { fetchImpl: counted.fetchImpl, jobs, io });
  const elapsedMs = now() - started;
  const { requests, maxInFlight } = counted.stats();
  return {
    jobs,
    targets: targets.length,
    elapsedMs,
    secondsPerRepository: elapsedMs / 1000 / targets.length,
    requests,
    maxInFlight,
    result,
  };
}

/**
 * Run the same named list with one worker (the old loop) and with `jobs`
 * workers (the default). The reported speedup is wall clock, so it is context,
 * not a guarantee: a loaded machine can make the wider run noisier. The
 * measured work (`requests` and `maxInFlight`) is what batching does guarantee
 * and what tests should assert.
 */
export async function runBenchmark({
  list = BENCHMARK_TARGETS,
  limit = BENCHMARK_LIMIT,
  latencyMs = BENCHMARK_LATENCY_MS,
  jobs = DEFAULT_JOBS,
  readFile,
  now,
} = {}) {
  const targets = readBenchmarkTargets({ list, limit, ...(readFile === undefined ? {} : { readFile }) });
  const before = await measureAuditList({
    targets,
    jobs: 1,
    latencyMs,
    fetchImpl: createLatencyFetch({ latencyMs }),
    now,
  });
  const after = await measureAuditList({
    targets,
    jobs,
    latencyMs,
    fetchImpl: createLatencyFetch({ latencyMs }),
    now,
  });
  return {
    list: Array.isArray(list) ? BENCHMARK_LIST : list,
    latencyMs,
    targets,
    before,
    after,
    speedup: before.elapsedMs / after.elapsedMs,
  };
}

/** The same lines the script prints, kept here so tests read one formatter. */
export function formatBenchmark(result, { root = ROOT } = {}) {
  const list = result.list.startsWith('(') ? result.list : path.relative(root, result.list) || result.list;
  const seconds = (value) => `${value.toFixed(3)} s`;
  return [
    `benchmark: ${result.targets.length} repositories from ${list}, ${result.latencyMs} ms per API request`,
    `  before   --jobs 1           ${(result.before.elapsedMs / 1000).toFixed(2)} s wall   ${seconds(result.before.secondsPerRepository)}/repository`,
    `  after    --jobs ${String(result.after.jobs).padEnd(10)} ${(result.after.elapsedMs / 1000).toFixed(2)} s wall   ${seconds(result.after.secondsPerRepository)}/repository (default)`,
    `  requests ${result.before.requests} before, ${result.after.requests} after   max in flight ${result.before.maxInFlight} before, ${result.after.maxInFlight} after`,
    `  speedup  ${result.speedup.toFixed(2)}x (wall clock, context only)`,
  ].join('\n');
}
