import { dirname, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { build, defineConfig, externalizeDepsPlugin, type UserConfig } from 'electron-vite'
import { build as viteBuild, normalizePath, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { noVncNotice } from './vite.web.config'
import { GMAIL_OAUTH_CLIENT_ENV, parseGmailOAuthClientJson } from './src/shared/utils/google-oauth-client'

const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf-8')) as { version: string }

// The built-in Desktop OAuth client of the Google catalog servers, Gmail and
// Google Calendar (src/shared/utils/google-oauth-client.ts). Release builds get
// the JSON from the ADF_GMAIL_OAUTH_CLIENT_JSON secret; without it the constant
// is undefined and both keep asking for the user's own client file. A
// malformed value fails the build (the message never includes the value).
// Only the daemon writes the file, so only its build gets the constant.
const gmailOAuthClient = parseGmailOAuthClientJson(process.env[GMAIL_OAUTH_CLIENT_ENV])
const daemonDefine = {
  __ADF_GMAIL_OAUTH_CLIENT__: gmailOAuthClient === undefined ? 'undefined' : JSON.stringify(gmailOAuthClient),
}

// The headless daemon (src/main/daemon/index.ts) ships as out/main/daemon.js;
// Studio runs it with ELECTRON_RUN_AS_NODE=1 (design daemon-backend.md §8.1).
//
// It is a second, separate main build (mode DAEMON_MODE) rather than a second
// rollup input of the Studio build: two inputs would move every module both
// graphs share into common chunks and change the order in which Studio's
// main-process modules run. This way out/main/index.js is byte-identical
// with or without the daemon entry.
const DAEMON_MODE = 'adf-daemon'

function daemonEntryPlugin(): Plugin {
  // Studio's resolved main outDir (`<outDir>/main`, honouring --outDir); the
  // daemon is written next to it.
  let mainOutDir = resolve(__dirname, 'out', 'main')
  let building: Promise<void> | null = null
  let rebuildQueued = false
  const buildDaemon = async (): Promise<void> => {
    // electron-vite's build() sets NODE_ENV and NODE_ENV_ELECTRON_VITE for
    // its own run; restore them so `electron-vite dev` keeps its values.
    const saved = { NODE_ENV: process.env.NODE_ENV, NODE_ENV_ELECTRON_VITE: process.env.NODE_ENV_ELECTRON_VITE }
    try {
      // electron-vite maps build.outDir X to X/main for the main build.
      await build({ configFile: resolve(__dirname, 'electron.vite.config.ts'), mode: DAEMON_MODE, ignoreConfigWarning: true, build: { outDir: dirname(mainOutDir) } })
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
  return {
    name: 'adf-daemon-entry',
    apply: 'build',
    configResolved(config) {
      mainOutDir = resolve(config.root, config.build.outDir)
    },
    // writeBundle runs after every main build, including each rebuild under
    // `electron-vite dev`, so the daemon never lags behind Studio's main. A
    // main rebuild that lands while the daemon builds queues one more daemon
    // build after it (several collapse into one).
    async writeBundle() {
      if (building) {
        rebuildQueued = true
        return building
      }
      building = (async () => {
        do {
          rebuildQueued = false
          await buildDaemon()
        } while (rebuildQueued)
      })().finally(() => { building = null })
      return building
    }
  }
}

// The Computer tab's display page (src/shared/desktop-frame.ts), written next
// to main's output, from where main serves it: its own build, so that it is
// these two files alone, also under `electron-vite dev`.
function desktopFramePlugin(): Plugin {
  let outDir = resolve(__dirname, 'out/desktop-frame')
  return {
    name: 'adf-desktop-frame',
    apply: 'build',
    configResolved(config) { outDir = resolve(config.root, config.build.outDir, '../desktop-frame') },
    async writeBundle() {
      await viteBuild({
        configFile: false,
        root: resolve(__dirname, 'src/desktop-frame'),
        plugins: [noVncNotice()],
        build: { target: 'es2022', outDir, emptyOutDir: true, modulePreload: false, rollupOptions: { output: { entryFileNames: 'viewer.js' } } },
      })
    },
  }
}

// Studio main and the daemon each start at a bootstrap entry (src/main/entry.ts,
// src/main/daemon/entry.ts) that checks the runtime and then imports the app.
// The app's chunk is written next to the entry, not under chunks/: its code
// resolves the preload, renderer, resources and daemon.js from __dirname.
function appChunkNames(app: string, name: string, others: string): (chunk: { moduleIds: string[] }) => string {
  // Rollup module ids use forward slashes; resolve() gives backslashes on Windows.
  const id = normalizePath(app)
  return (chunk) => (chunk.moduleIds.includes(id) ? name : others)
}

export default defineConfig(({ mode }): UserConfig => {
  if (mode === DAEMON_MODE) {
    return {
      main: {
        plugins: [externalizeDepsPlugin()],
        define: { ...daemonDefine, __ADF_VERSION__: JSON.stringify(pkg.version) },
        build: {
          // Studio's main build already wrote out/main.
          emptyOutDir: false,
          rollupOptions: {
            // And the process that runs agents' SQL, for the daemon and for Studio (src/main/adf/db-reader.ts).
            input: { daemon: resolve(__dirname, 'src/main/daemon/entry.ts'), 'db-process': resolve(__dirname, 'src/main/adf/db-process.ts') },
            output: { chunkFileNames: appChunkNames(resolve(__dirname, 'src/main/daemon/index.ts'), 'daemon-main.js', 'daemon-chunks/[name]-[hash].js') }
          }
        }
      }
    }
  }
  return {
    main: {
      plugins: [externalizeDepsPlugin(), daemonEntryPlugin(), desktopFramePlugin()],
      build: {
        // A bootstrap entry: out/main/index.js checks the runtime before the app loads (src/main/entry.ts).
        rollupOptions: {
          input: { index: resolve(__dirname, 'src/main/entry.ts') },
          output: { chunkFileNames: appChunkNames(resolve(__dirname, 'src/main/index.ts'), 'studio-main.js', 'chunks/[name]-[hash].js') }
        }
      }
    },
    preload: {
      plugins: [externalizeDepsPlugin()]
    },
    renderer: {
      plugins: [react()],
      // electron-vite leaves the renderer unminified. Hidden source maps keep
      // stack traces mappable without a sourceMappingURL in the shipped code.
      build: { minify: 'esbuild', sourcemap: 'hidden' }
    }
  }
})
