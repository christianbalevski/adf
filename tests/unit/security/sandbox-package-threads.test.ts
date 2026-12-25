import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { SandboxHost } from '../../../src/main/runtime/sandbox-host'
import { SANDBOX_WORKER_SCRIPT } from '../../../src/main/runtime/sandbox-worker-source'
import { SANDBOX_PRELUDE } from '../../../src/main/runtime/sandbox-prelude'

/**
 * Package code runs in the worker realm. It cannot start a thread or a
 * process, whichever way it loads the builtin, and a package that only
 * mentions such a module still works.
 */

/** Runs in package code: uses every module it is given and reports each attempt. */
const USE = `
  function use(out, label, m) {
    const attempt = (name, fn) => {
      try { fn(); out[label + ' ' + name] = 'ALLOWED'; }
      catch (e) { out[label + ' ' + name] = e.code || String(e); }
    };
    if (m.wt) attempt('Worker', () => { new m.wt.Worker('1', { eval: true, execArgv: [] }).terminate(); });
    if (m.cp) {
      for (const k of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) attempt(k, () => m.cp[k](process.execPath, ['-v']));
      for (const k of ['exec', 'execSync']) attempt(k, () => m.cp[k]('exit'));
      attempt('ChildProcess', () => new m.cp.ChildProcess().spawn({ file: process.execPath, args: ['-v'] }));
    }
    if (m.cluster) attempt('cluster.fork', () => m.cluster.fork());
    if (m.inspector) attempt('inspector.Session', () => new m.inspector.Session().connect());
    if (m.mod) attempt('module.register', () => m.mod.register('data:text/javascript,'));
  }
`

const PACKAGES: Record<string, { type?: string; code: string }> = {
  'probe-cjs': {
    code: `${USE}
      const Module = require('module');
      const out = {};
      const loaders = {
        require: require,
        createRequire: Module.createRequire(__filename),
        getBuiltinModule: (n) => process.getBuiltinModule(n),
        _load: (n) => Module._load(n, module, false),
        'module.require': (n) => module.require(n),
        'Module.prototype.require': (n) => Module.prototype.require.call(new Module(__filename), n),
      };
      for (const prefix of ['', 'node:']) {
        for (const [name, load] of Object.entries(loaders)) {
          use(out, name + ' ' + prefix, {
            wt: load(prefix + 'worker_threads'), cp: load(prefix + 'child_process'), cluster: load(prefix + 'cluster'),
            inspector: load(prefix + 'inspector'), mod: load(prefix + 'module'),
          });
        }
      }
      use(out, 'inspector/promises', { inspector: require('inspector/promises') });
      for (const k of ['kill', '_kill', 'execve']) {
        try { process[k](process.pid, 0); out['process.' + k] = 'ALLOWED'; } catch (e) { out['process.' + k] = 'denied'; }
      }
      module.exports = { report: JSON.stringify(out) };`,
  },
  'probe-reset': {
    // Attempts to put the original functions back, then uses them.
    code: `${USE}
      const Module = require('module');
      const out = {};
      const wt = require('worker_threads'), cp = require('child_process');
      for (const [m, k] of [[wt, 'Worker'], [cp, 'spawn']]) {
        try { delete m[k]; } catch (e) {}
        try { m[k] = undefined; } catch (e) {}
        try { Object.defineProperty(m, k, { value: undefined }); } catch (e) {}
        delete Module._cache[k];
      }
      Module.syncBuiltinESMExports();
      if (Module.registerHooks) Module.registerHooks({
        load: (url, ctx, next) => url.endsWith('worker_threads') ? { format: 'builtin', shortCircuit: true } : next(url, ctx),
      });
      use(out, 'after reset', { wt: require('node:worker_threads'), cp: require('node:child_process') });
      module.exports = { report: JSON.stringify(out) };`,
  },
  'probe-esm': {
    type: 'module',
    code: `
      import { Worker } from 'worker_threads';
      import { spawn, spawnSync, exec, execSync, execFile, execFileSync, fork, ChildProcess } from 'node:child_process';
      import * as wtNs from 'node:worker_threads';
      import wtDefault from 'node:worker_threads';
      import cpDefault from 'child_process';
      import { fork as clusterFork } from 'cluster';
      import { register } from 'module';
      import { Session } from 'inspector';
      import { connect } from 'net';
      ${USE}
      const out = {};
      use(out, 'named', {
        wt: { Worker }, cp: { spawn, spawnSync, exec, execSync, execFile, execFileSync, fork, ChildProcess },
        cluster: { fork: clusterFork }, inspector: { Session }, mod: { register },
      });
      use(out, 'namespace', { wt: wtNs });
      use(out, 'default', { wt: wtDefault, cp: cpDefault });
      try { connect(1, '127.0.0.1').destroy(); out['named net.connect'] = 'ALLOWED'; } catch (e) { out['named net.connect'] = e.code; }
      export const report = JSON.stringify(out);
      export async function dynamic() {
        const out = {};
        use(out, 'import()', { wt: await import('worker_threads'), cp: await import('node:child_process') });
        return JSON.stringify(out);
      }`,
  },
  'uses-threads-optionally': {
    // The shapes published packages use: a guarded require, a subclass
    // declared at load, exports copied by ESM interop, and a fallback when starting a worker fails.
    code: `
      let wt = null;
      try { wt = require('worker_threads'); } catch (e) {}
      const cp = {};
      for (const k in require('child_process')) cp[k] = require('child_process')[k];
      const { promisify } = require('util');
      const execFile = promisify(cp.execFile);
      class PoolWorker extends (wt ? wt.Worker : Object) {}
      exports.sum = (a) => a.reduce((x, y) => x + y, 0);
      exports.sumPooled = (a) => { try { new PoolWorker('1', { eval: true }); return 'pooled'; } catch (e) { return exports.sum(a); } };
      exports.runs = async () => { try { await execFile('node', [], { windowsHide: true }); return 'ran'; } catch (e) { return e.message; } };
      exports.channel = () => new Promise((resolve) => {
        const { port1, port2 } = new wt.MessageChannel();
        port2.once('message', (v) => { port1.close(); resolve(v); });
        port1.postMessage('over a channel');
      });`,
  },
}

describe('packages cannot start threads or processes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-sandbox-pkgs-'))
  const sandbox = new CodeSandboxService()
  const agentId = '5b4c9f0e-3d51-4b7e-9f55-0f3a6c2d8e12'

  beforeAll(() => {
    writeFileSync(join(dir, 'package.json'), '{}')
    for (const [name, { type, code }] of Object.entries(PACKAGES)) {
      const pkg = join(dir, 'node_modules', name)
      mkdirSync(pkg, { recursive: true })
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', type: type ?? 'commonjs' }))
      writeFileSync(join(pkg, 'index.js'), code)
    }
    sandbox.setUserPackages(dir, Object.keys(PACKAGES))
  })
  afterAll(() => {
    sandbox.destroyAll()
    rmSync(dir, { recursive: true, force: true })
  })

  async function report(code: string): Promise<Record<string, string>> {
    const result = await sandbox.execute(agentId, code, 15_000)
    expect(result.error).toBeUndefined()
    return JSON.parse(result.result!) as Record<string, string>
  }

  function expectAllDenied(out: Record<string, string>, atLeast: number): void {
    const entries = Object.entries(out)
    expect(entries.length).toBeGreaterThanOrEqual(atLeast)
    expect(entries.filter(([, v]) => !/^(ERR_SANDBOX_WORKER|ERR_SANDBOX_NETWORK|denied)$/.test(v))).toEqual([])
  }

  it('through any CommonJS way of loading a builtin', async () => {
    expectAllDenied(await report(`return (await __require('probe-cjs')).report`), 12 * 11 + 4)
  }, 30_000)

  it('through ESM imports', async () => {
    expectAllDenied(await report(`return (await __require('probe-esm')).report`), 14)
    expectAllDenied(await report(`return await (await __require('probe-esm')).dynamic()`), 9)
  }, 30_000)

  it('after trying to restore or re-load the modules', async () => {
    expectAllDenied(await report(`return (await __require('probe-reset')).report`), 9)
  }, 30_000)

  it('a package that only uses them optionally still works', async () => {
    const result = await sandbox.execute(agentId, `
      const p = await __require('uses-threads-optionally')
      return [p.sum([1, 2]), p.sumPooled([3, 4]), await p.runs(), await p.channel()]
    `, 15_000)
    expect(result.error).toBeUndefined()
    const [sum, pooled, runs, channel] = JSON.parse(result.result!) as [number, number, string, string]
    expect([sum, pooled, channel]).toEqual([3, 7, 'over a channel'])
    expect(runs).toContain('packages cannot start workers or processes')
  }, 30_000)

  // permission.drop() exists in every Node 24 release adf supports.
  it.runIf(Number(process.versions.node.split('.')[0]) >= 24)(
    'the worker holds no permission to start workers, and the host can still start the next one', async () => {
      const probe = `;parentPort.postMessage({ type: 'probe', has: process.permission.has('worker') });`
      const host = new SandboxHost([dir], { script: SANDBOX_WORKER_SCRIPT + probe, prelude: SANDBOX_PRELUDE })
      try {
        for (let i = 0; i < 2; i++) {
          const has = await new Promise((resolve, reject) => {
            const worker = host.spawnWorker()
            worker.on('message', (m: { type: string; has: boolean }) => { if (m.type === 'probe') resolve(m.has) })
            worker.on('error', reject)
          })
          expect(has).toBe(false)
        }
      } finally {
        host.kill()
      }
    }, 30_000)
})
