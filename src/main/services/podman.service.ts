import { ensureNetworkRelay } from './network-relay'
import type { AgentNetworks } from './agent-network'
import type { NetworkRule } from '../../shared/utils/agent-network'
import { carriedDisk, carryDisk, dropCarriedDisk, NETWORK_RULE_LABEL, networkRuleKey, podmanNetworkArgs, readNetworkRuleKey } from './container-network'
import { activePolicy } from './compute-policy'
import { startLoopbackTunnel } from './container-loopback'
/**
 * Shared Podman container lifecycle manager for the ADF compute environment.
 *
 * - One container serves all agents, namespaced via /workspace/{agentId}/
 * - Always runs with --network=bridge, except the container of an agent with a
 *   network limit (container-network.ts)
 * - Started on first need, stopped when no agents require it (with delay)
 * - Provides exec(), copyToContainer(), copyFromContainer() for the
 *   MCP transport layer and fs_transfer tool.
 */

import { createHash } from 'crypto'
import { containerExec, firecrackerImage, firecrackerName, vmMonitor, vmNetwork, ensureVm, isFirecracker, isNewEnvironment, readyVm, removeVm, stopVm, vmClient, vmCopy } from './firecracker'
import { removeSpareRecord, spareLabel, spareOwner, sparePrefix, type AgentOwner, type Spare } from './compute-pool'
import { IsolatedCompute, onlyKeepalive } from './isolated-compute'
import { environmentRecipe, PodmanImages } from './podman-image'
import { ContainerRecord, type ContainerPhaseInfo, type ProvisionFailure } from './container-record'
import { gradientWallpaperPng } from './desktop-wallpaper'
import { execFile, spawn, type ChildProcess } from 'child_process'
import { cpus as hostCpus, tmpdir, totalmem } from 'os'
import { join } from 'path'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, promises as fsp } from 'fs'
import { EventEmitter } from 'events'
import { createServer } from 'net'
import { checkPodmanAvailability } from './podman-bootstrap'
import { processComputeUsers, type ComputeUsers, type OtherComputeUsers } from './compute-users'
import type { ContainerOverview, ContainerSummary, ContainerPhase, ContainerPhaseEvent, ComputeSetupResult } from '../../shared/types/compute.types'
import { CONTAINER_MEMORY_MAX_MB, CONTAINER_MEMORY_MIN_MB, DEFAULT_COMPUTE_SETTINGS, effectiveContainerMemoryMb, numeric, type readComputeSettings } from '../../shared/constants/compute-defaults'
import { killedByTimeout } from '../utils/exec-timeout'
import { killTree } from '../utils/child-registry'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ComputeEnvStatus =
  | 'not_installed'
  | 'machine_stopped'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'error'

export interface ComputeEnvInfo {
  privateByDefault?: boolean
  status: ComputeEnvStatus
  containerName: string
  activeAgents: string[]
  error?: string
  /** Containers this runtime's last stop left running because another
   *  runtime uses them (status reads `stopped`, the container does not). */
  leftRunning?: LeftRunningContainer[]
}

export interface LeftRunningContainer {
  name: string
  /** Other runtimes using it ("daemon pid 4242"); empty when unknown. */
  holders: string[]
  reason: string
}

/** Emitted when a browser process first appears inside an agent's isolated container. */
export interface BrowserSessionEventPayload {
  agentId: string
  agentName: string
  agentFilePath: string
  containerName: string
  hostPort: number
  timestamp: number
}

interface PodmanServiceEvents {
  'status-changed': (info: ComputeEnvInfo) => void
  'browser-session': (payload: BrowserSessionEventPayload) => void
  'container-phase': (payload: ContainerPhaseEvent) => void
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SHARED_CONTAINER = 'adf-mcp'

/** Label recording the host port published to the container's noVNC (6080).
 *  First entry of the generic io.adf.port.* scheme for exposing container ports. */
const NOVNC_PORT_LABEL = 'io.adf.port.novnc'
const RUNTIME_PLATFORM_LABEL = 'io.adf.runtime.platform'
const RUNTIME_SCHEMA_LABEL = 'io.adf.runtime.schema'
const RUNTIME_BROWSER_COMPAT_LABEL = 'io.adf.runtime.browser-compat'
const RUNTIME_SCHEMA = '4'

/** Peer network isolation: containers created at this version carry an
 *  in-container firewall that drops inbound from sibling containers on the
 *  shared bridge. Bumping the version marks older containers `outdated` so the
 *  UI can offer a (data-losing) rebuild. */
const PEER_ISOLATION_LABEL = 'io.adf.peer-isolation'
const PEER_ISOLATION_VERSION = 'v1'

/** nftables INPUT filter run in each isolation-capable container on every
 *  bring-up. All managed containers share podman's default bridge (user-
 *  defined networks have no outbound on macOS podman-machine), so peers are
 *  fenced off here instead. Host port-forwards arrive from the container's own
 *  IP and are allowed; sibling containers arrive from other bridge addresses
 *  and their new connections are dropped. Idempotent (flush then rebuild). */
const PEER_FIREWALL_SCRIPT = [
  `own=$(ip -o -4 addr show scope global 2>/dev/null | awk '{print $4}' | head -1)`,
  `[ -n "$own" ] || { echo 'peer-firewall: no global IPv4 address' >&2; exit 1; }`,
  `ip=\${own%/*}`,
  `nft add table inet adf 2>/dev/null || true`,
  `nft add chain inet adf input '{ type filter hook input priority filter; policy accept; }' 2>/dev/null || true`,
  `nft flush chain inet adf input`,
  `nft add rule inet adf input ct state established,related accept`,
  `nft add rule inet adf input iifname lo accept`,
  `nft add rule inet adf input ip saddr "$ip" accept`,
  `nft add rule inet adf input ip saddr "$own" ct state new drop`,
].join('; ')
// Must stay below the ephemeral range (Linux and the podman machine start at 32768).
const NOVNC_PORT_BASE = 26580
const NOVNC_CONTAINER_PORT = 6080
/** Browser watcher cadence: a few fast polls right after start, then slow.
 *  Each poll is a `podman exec` round-trip into the VM (0.3-1.5s). */
const BROWSER_WATCH_FAST_MS = 3000
const BROWSER_WATCH_SLOW_MS = 15_000
const BROWSER_WATCH_FAST_POLLS = 5
/** Short timeout for cheap status-class podman calls (stop/ps/inspect/list) so
 *  a hung podman machine cannot stall shutdown by 30s per call. Provisioning
 *  calls (machine init/start, pull, apt) keep their long timeouts. */
const QUICK_EXEC_TIMEOUT_MS = 7_000
/** Retry timeout for status calls whose quick attempt TIMED OUT. VM wake
 *  latency (applehv after host sleep on macOS, WSL cold start on Windows) can
 *  stall even `container inspect` well past the quick budget without anything
 *  being wrong — misreading that as "container missing" would trigger a
 *  doomed create ("name already in use") and a bring-up failure loop. */
const LONG_STATUS_TIMEOUT_MS = 30_000
/** `podman stop -t 5` gives the container its own 5s grace period before the
 *  kill, so the exec needs comfortable headroom beyond that. */
const STOP_EXEC_TIMEOUT_MS = 12_000
/** One file or directory copy into or out of a container. */
const COPY_TIMEOUT_MS = 120_000
const INTERRUPTED = 'interrupted before it was complete'
/** Podman machine VMs (applehv on macOS, WSL on Windows) keep their own clock.
 *  After host sleep it lags by exactly the sleep time until chrony inside the
 *  VM notices — minutes after wake. A fresh container inherits that clock:
 *  apt-get rejects Debian's Release files as "not valid yet" (exit 100) and
 *  TLS certificates read as not-yet-valid. Skew past this is stepped before
 *  anything time-sensitive runs. */
const CLOCK_SKEW_TOLERANCE_S = 30
/** Routine (non-provisioning) clock checks are throttled to this interval. */
const CLOCK_CHECK_INTERVAL_MS = 5 * 60_000
/** Shared named volume for the npm/npx cache so the second+ agent container
 *  hits a warm cache instead of cold npm registry resolution per `npx -y`. */
const NPM_CACHE_VOLUME = 'adf-npx-cache'
export const NPM_CACHE_MOUNT = '/var/cache/adf-npm'
const BROWSER_CDP_PORT = 9222
const BROWSER_PROFILE_DIR = '/var/lib/adf/browser-profile'

/** Desktop config root: XDG_CONFIG_HOME for openbox, tint2, jgmenu, pcmanfm
 *  and GTK, plus the panel launcher .desktop entries and the wallpaper.
 *  Written when the generated set changes (see DESKTOP_CONFIG_VERSION). */
const DESKTOP_CONFIG_DIR = '/var/lib/adf/desktop'

/** Managed-browser control script (see browserControlScript) and the hold
 *  marker `adf-browser stop` sets so nothing starts the browser again. */
const BROWSER_CONTROL_SCRIPT = '/usr/local/bin/adf-browser'
const BROWSER_HOLD_FILE = '/tmp/adf-browser/hold'
/** `adf-browser start` exit status while `stop` holds the browser down. */
const BROWSER_HELD_EXIT_CODE = 3
/** Leave room for slow cold starts under nested virtualization. */
const browserStartTimeout = (name: string) => isFirecracker(name) ? 240_000 : 35_000

/** Complete flat icon set (~16 MB). Adwaita stays installed as GTK's own
 *  dependency but ships only symbolic icons in bookworm. */
const DESKTOP_ICON_THEME = 'elementary-xfce'
/** Session bus at a fixed address so every desktop process (daemons, the
 *  browser script, apps launched from the panel) shares one bus; GSettings-
 *  backed apps cannot persist preferences without it. */
const DESKTOP_DBUS_SOCKET = '/tmp/adf-browser/dbus.sock'
const DESKTOP_ENV = `export DISPLAY=:99 XDG_CONFIG_HOME='${DESKTOP_CONFIG_DIR}' DBUS_SESSION_BUS_ADDRESS='unix:path=${DESKTOP_DBUS_SOCKET}'`
const DESKTOP_FONT = 'Noto Sans 10'
const DESKTOP_TERMINAL_COMMAND = 'lxterminal --working-directory=/workspace'
const DESKTOP_FILES_COMMAND = 'pcmanfm /workspace'

/** tint2 panel: app menu, launchers (browser, files, terminal), window
 *  buttons, clock. Flat and dark; background ids are positional
 *  (1 = panel, 2 = task, 3 = active task, 4 = urgent task). */
const DESKTOP_TINT2RC = `# ADF desktop panel (written by ADF Studio on every desktop start)
rounded = 0
border_width = 0
background_color = #1c1c21 100
border_color = #000000 0
rounded = 4
border_width = 0
background_color = #ffffff 8
border_color = #000000 0
background_color_hover = #ffffff 14
border_color_hover = #000000 0
rounded = 4
border_width = 0
background_color = #ffffff 22
border_color = #000000 0
background_color_hover = #ffffff 26
border_color_hover = #000000 0
rounded = 4
border_width = 0
background_color = #d97706 100
border_color = #000000 0

panel_items = LTC
panel_size = 100% 34
panel_margin = 0 0
panel_padding = 6 3 6
panel_background_id = 1
wm_menu = 1
panel_dock = 0
panel_position = bottom center horizontal
panel_layer = normal
panel_monitor = all
strut_policy = follow_size
panel_window_name = tint2
disable_transparency = 1
mouse_effects = 1
font_shadow = 0

taskbar_mode = single_desktop
taskbar_padding = 0 0 4
taskbar_background_id = 0
taskbar_active_background_id = 0
taskbar_name = 0
task_text = 1
task_icon = 1
task_centered = 0
task_maximum_size = 220 30
task_padding = 8 3 6
task_tooltip = 1
task_font = ${DESKTOP_FONT}
task_font_color = #e6e6e6 100
task_active_font_color = #ffffff 100
task_background_id = 2
task_active_background_id = 3
task_urgent_background_id = 4
task_iconified_background_id = 2
mouse_left = toggle_iconify
mouse_middle = none
mouse_right = close
mouse_scroll_up = none
mouse_scroll_down = none

launcher_padding = 2 2 6
launcher_background_id = 0
launcher_icon_background_id = 0
launcher_icon_size = 22
launcher_icon_theme = ${DESKTOP_ICON_THEME}
launcher_icon_theme_override = 1
startup_notifications = 0
launcher_tooltip = 1
launcher_item_app = ${DESKTOP_CONFIG_DIR}/apps.desktop
launcher_item_app = ${DESKTOP_CONFIG_DIR}/browser.desktop
launcher_item_app = ${DESKTOP_CONFIG_DIR}/files.desktop
launcher_item_app = ${DESKTOP_CONFIG_DIR}/terminal.desktop

time1_format = %H:%M
time1_font = ${DESKTOP_FONT}
clock_font_color = #e6e6e6 100
clock_padding = 8 0
clock_background_id = 0
clock_tooltip = %A %d %B
`

/** jgmenu: the panel's application menu, generated from every installed
 *  .desktop file (so apt-installed apps show up by themselves). */
const DESKTOP_JGMENURC = `stay_alive = 0
csv_cmd = apps
position_mode = pointer
menu_width = 260
menu_padding_top = 8
menu_padding_right = 8
menu_padding_bottom = 8
menu_padding_left = 8
menu_radius = 6
menu_border = 1
item_height = 30
item_padding_x = 8
item_radius = 4
icon_size = 22
icon_theme = ${DESKTOP_ICON_THEME}
font = ${DESKTOP_FONT}
color_menu_bg = #1c1c21 100
color_menu_border = #3a3a42 100
color_norm_bg = #000000 0
color_norm_fg = #e6e6e6 100
color_sel_bg = #ffffff 22
color_sel_fg = #ffffff 100
color_sep_fg = #3a3a42 100
color_title_fg = #9a9aa3 100
color_title_bg = #000000 0
`

/** pcmanfm --desktop: wallpaper + right-click desktop menu (with its own
 *  "Desktop Preferences"). No icons on the desktop — /workspace is one click
 *  away on the panel. */
const DESKTOP_PCMANFM_ITEMS = `[*]
wallpaper_mode=stretch
wallpaper_common=1
wallpaper=${DESKTOP_CONFIG_DIR}/wallpaper.png
desktop_bg=#1a1f2b
desktop_fg=#e6e6e6
desktop_shadow=#000000
desktop_font=${DESKTOP_FONT}
show_wm_menu=0
show_documents=0
show_trash=0
show_mounts=0
`
const DESKTOP_WALLPAPER_TOP: [number, number, number] = [0x2a, 0x33, 0x46]
const DESKTOP_WALLPAPER_BOTTOM: [number, number, number] = [0x12, 0x15, 0x1c]

const DESKTOP_GTK_SETTINGS = `[Settings]
gtk-icon-theme-name=${DESKTOP_ICON_THEME}
gtk-font-name=${DESKTOP_FONT}
gtk-cursor-theme-name=Adwaita
`
const DESKTOP_LIBFM_CONF = `[config]
terminal=lxterminal
`
/** Generic "monospace" resolves to DejaVu Sans Mono. Unset, fontconfig picks
 *  Nimbus Mono PS (a thin Courier clone) — near-illegible over VNC. System-wide
 *  so the terminal, xterm, the editor and Chromium's fixed-width font agree. */
const DESKTOP_FONTCONFIG = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<!-- Written by ADF Studio -->
<fontconfig>
  <alias binding="strong"><family>monospace</family><prefer><family>DejaVu Sans Mono</family></prefer></alias>
</fontconfig>
`
/** LXTerminal: DejaVu Sans Mono, light text on the panel colour (the stock
 *  #aaaaaa on black is low contrast), Tango palette (the stock VGA blue is
 *  unreadable on a dark background). The palette keys apply only under
 *  color_preset=Custom; any named preset overrides them. */
const DESKTOP_TERMINAL_PALETTE = ['#000000', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf', '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec']
const DESKTOP_LXTERMINAL_CONF = `[general]
fontname=DejaVu Sans Mono 11
bgcolor=#1c1c21
fgcolor=#e6e6e6
color_preset=Custom
${DESKTOP_TERMINAL_PALETTE.map((color, i) => `palette_color_${i}=${color}`).join('\n')}
scrollback=5000
geometry_columns=100
geometry_rows=30
`
const BROWSER_MIME_TYPES = ['text/html', 'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'x-scheme-handler/http', 'x-scheme-handler/https']
/** Web content, images and PDFs open in the managed browser — no extra viewers. */
const DESKTOP_MIMEAPPS = `[Default Applications]
${BROWSER_MIME_TYPES.map((mime) => `${mime}=adf-browser.desktop`).join('\n')}
`

/** Openbox root menu (right-click on the panel; the desktop has pcmanfm's). */
const DESKTOP_OPENBOX_MENU = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_menu xmlns="http://openbox.org/3.4/menu">
<menu id="root-menu" label="ADF">
  <item label="Browser"><action name="Execute"><execute>${BROWSER_CONTROL_SCRIPT} resume</execute></action></item>
  <item label="Files"><action name="Execute"><execute>${DESKTOP_FILES_COMMAND}</execute></action></item>
  <item label="Terminal"><action name="Execute"><execute>${DESKTOP_TERMINAL_COMMAND}</execute></action></item>
</menu>
</openbox_menu>
`

const desktopEntry = (name: string, comment: string, exec: string, icon: string, extra = ''): string =>
  `[Desktop Entry]\nType=Application\nName=${name}\nComment=${comment}\nExec=${exec}\nIcon=${icon}\n${extra}`

/** Panel launcher: the human override — lifts a hold (`resume`). */
const DESKTOP_BROWSER_LAUNCHER = desktopEntry(
  'Browser', 'ADF managed Chromium (opens a window in the running session)',
  `${BROWSER_CONTROL_SCRIPT} resume %U`, 'chromium',
)
/** Default handler for web content, images and PDFs (respects a hold). Not a
 *  menu entry: the menu's Chromium entry is the stock one, rewritten below. */
const DESKTOP_BROWSER_HANDLER = desktopEntry(
  'Browser', 'ADF managed Chromium',
  `${BROWSER_CONTROL_SCRIPT} start %U`, 'chromium',
  `NoDisplay=true\nMimeType=${BROWSER_MIME_TYPES.join(';')};\n`,
)
/** Debian's chromium.desktop runs /usr/bin/chromium, which refuses to start as
 *  root without --no-sandbox — an unmanaged launch from the app menu did
 *  nothing. jgmenu does not honour a same-id shadow under /usr/local/share, so
 *  the stock entry itself is pointed at the managed launch (idempotent sed). */
const STOCK_CHROMIUM_ENTRY_SED = `sed -i 's#^Exec=/usr/bin/chromium#Exec=${BROWSER_CONTROL_SCRIPT} start#' /usr/share/applications/chromium.desktop 2>/dev/null || true`

/** Shell fragment writing a file from a base64 blob — multi-line text or
 *  binary content crosses `sh -c` without escaping hazards. */
const shellWriteFile = (path: string, content: string | Buffer): string =>
  `printf '%s' '${(Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')).toString('base64')}' | base64 -d > '${path}'`

/** The managed-browser control script: one definition of the Chromium
 *  launch, shared by Studio (desktop boot, MCP attach), the panel/menu
 *  launcher and agents (compute_exec). The browser opens on demand and stays
 *  closed when the user closes it — nothing relaunches it behind their back.
 *  `start` hands a URL to a running instance (same profile dir) and exits, is
 *  a no-op with no URL while it runs, refuses while `stop` holds it down
 *  (exit 3), and otherwise launches detached (setsid survives the one-shot
 *  exec it was called from) and returns once CDP answers. `resume` is the
 *  explicit override that lifts a hold — the panel button runs it. */
function browserControlScript(chromium: string, identity: BrowserHostIdentity, containerName: string): string {
  const vm = isFirecracker(containerName)
  const timeout = browserStartTimeout(containerName)
  // Use Mesa llvmpipe in guests without a virtual GPU.
  const graphics = vm
    ? '--use-gl=angle --use-angle=gl --ignore-gpu-blocklist --enable-webgl --disable-gpu-compositing --disable-gpu-rasterization --disable-features=Vulkan --disable-gpu-watchdog --disable-background-networking --disable-component-update --renderer-process-limit=2'
    : '--enable-unsafe-swiftshader'
  return `#!/bin/sh
# ADF managed browser control. Written by ADF Studio on every desktop start.
#   adf-browser start [url]  open the managed Chromium, or hand a URL to / raise the running one; exit 3 while held
#   adf-browser stop         stop it and hold it down: nothing starts it until resume
#   adf-browser resume [url] lift the hold and start it
#   adf-browser status       running | held | stopped | running-no-cdp
HOLD='${BROWSER_HOLD_FILE}'
PROFILE='${BROWSER_PROFILE_DIR}'
${DESKTOP_ENV} TZ='${identity.timezone}' LANG=C.UTF-8 LC_ALL=C.UTF-8
mkdir -p "$PROFILE" /tmp/adf-browser
# Bounded: a Chromium still shutting down accepts the connection and never answers.
cdp_up() { wget -q -T ${vm ? 10 : 2} -t 1 -O /dev/null http://127.0.0.1:${BROWSER_CDP_PORT}/json/version 2>/dev/null; }
# Chromium is usually stopped by a container or display restart, so it
# believes it crashed and asks "Restore pages?" on the next start. Mark the
# last exit clean and restore the last session without asking.
# (--disable-session-crashed-bubble no longer does anything.)
# --no-sandbox: Chromium runs as root here and won't start as root with its
# sandbox on. The sandbox would guard nothing: the agent already controls the
# container as root, and the container is the boundary. --test-type drops the
# "unsupported command-line flag" bar that would say otherwise.
# --enable-unsafe-swiftshader: no GPU here, and without it WebGL is unavailable and pages fall back to paths that can
# misbehave. It renders on the CPU; "unsafe" because page shaders run through SwiftShader. With --no-sandbox, a page that
# exploits it is root in this container, and can write the npm cache that all managed containers share.
launch() {
  sed -i 's/"exit_type":"Crashed"/"exit_type":"Normal"/' "$PROFILE/Default/Preferences" 2>/dev/null
  exec '${chromium}' --no-sandbox --test-type ${graphics} --disable-dev-shm-usage --start-maximized --no-first-run --no-default-browser-check --password-store=basic --restore-last-session --hide-crash-restore-bubble --lang='${identity.locale}' --user-data-dir="$PROFILE" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${BROWSER_CDP_PORT} "$@" </dev/null >>/tmp/adf-browser/chromium.log 2>&1
}
# Browser (main) processes only — renderers/zygotes carry --type= and follow their parent.
browser_pids() {
  for pid in $(pgrep -f -- "--user-data-dir=$PROFILE"); do
    [ -r /proc/$pid/cmdline ] || continue
    grep -qz -- '--type=' /proc/$pid/cmdline 2>/dev/null || echo $pid
  done
}
# TERM, then KILL: a browser stuck on a beforeunload prompt must not keep the profile.
kill_browser() {
  kill -TERM $(browser_pids) 2>/dev/null
  i=0; while [ -n "$(browser_pids)" ] && [ $i -lt 40 ]; do i=$((i+1)); sleep 0.25; done
  [ -z "$(browser_pids)" ] && return 0
  kill -KILL $(browser_pids) 2>/dev/null
  i=0; while [ -n "$(browser_pids)" ] && [ $i -lt 8 ]; do i=$((i+1)); sleep 0.25; done
  [ -z "$(browser_pids)" ]
}
cmd="$1"; [ $# -gt 0 ] && shift
case "$cmd" in
  start)
    if [ -f "$HOLD" ]; then echo "managed Chromium is held down by 'adf-browser stop'; run 'adf-browser resume'" >&2; exit 3; fi
    # Running: hand a URL to it, or (panel button, no URL) raise its windows —
    # by title, so Chromium's hidden helper windows are not mapped onto the panel.
    if cdp_up; then [ $# -gt 0 ] && launch "$@"; xdotool search --name " - Chromium$" windowactivate %@ >/dev/null 2>&1; exit 0; fi
    # A Chromium that owns the profile but serves no CDP (crash, port clash)
    # would swallow our launch via its singleton: reclaim the profile first.
    [ -n "$(browser_pids)" ] && kill_browser
    # No URL: the restored session is the window (no extra blank tab per start).
    ${vm ? 'if [ "$#" -eq 0 ] && [ ! -f "$PROFILE/Default/Preferences" ]; then set -- about:blank; fi' : ''}
    setsid -f "$0" launch-detached "$@" </dev/null >/dev/null 2>&1
    i=0; while ! cdp_up && [ $i -lt ${(timeout - 10_000) / 250} ]; do i=$((i+1)); sleep 0.25; done
    cdp_up || { echo "managed Chromium did not come up; see /tmp/adf-browser/chromium.log" >&2; exit 1; } ;;
  # Rotate here, once per fresh browser: launch() also hands URLs to a running one, whose log this would cut.
  launch-detached) mv -f /tmp/adf-browser/chromium.log /tmp/adf-browser/chromium.log.1 2>/dev/null; launch "$@" ;;
  stop)
    touch "$HOLD"
    kill_browser || { echo "managed Chromium still running" >&2; exit 1; } ;;
  resume) rm -f "$HOLD"; exec "$0" start "$@" ;;
  status)
    if cdp_up; then echo running
    elif [ -f "$HOLD" ]; then echo held
    elif [ -n "$(browser_pids)" ]; then echo running-no-cdp
    else echo stopped; fi ;;
  *) echo "usage: adf-browser start [url] | stop | resume [url] | status" >&2; exit 2 ;;
esac
`
}

/** Zombie-safe check for a live process by comm name (ERE alternation allowed).
 *  Dead exec-session children linger as zombies under `sleep infinity` (which
 *  never reaps), so plain pgrep would false-positive forever. */
const aliveTest = (namePattern: string) =>
  `ps -eo stat=,comm= | grep -Ev '^Z' | grep -Eq ' (${namePattern})$'`
const aliveCheck = (namePattern: string) => `${aliveTest(namePattern)} && echo yes || echo no`

/** Poll a shell test (exit 0 = ready) every 250 ms; exit 1 after `tries`. */
const waitUntil = (test: string, tries = 40) =>
  `i=0; while [ $i -lt ${tries} ] && ! { ${test}; }; do i=$((i+1)); sleep 0.25; done; { ${test}; }`

/** Display stack daemons. Started via `podman exec -d` — a one-shot exec's
 *  background children are killed when its session ends, so detached exec
 *  sessions (reaped by their own conmon) are the only way to keep daemons
 *  alive under the container's `sleep infinity` PID 1.
 *
 *  Xtigervnc is X server + VNC server in one and supports dynamic desktop
 *  resize — the agent sets the size with `xrandr --fb`, and the noVNC viewer
 *  scales to fit (or, with "Match tab size", resizes the desktop to the tab).
 *  Openbox (window manager), tint2 (panel: app menu, launchers, task
 *  buttons) and pcmanfm (wallpaper, file manager) make it a small standard desktop: every window gets a close
 *  button and a task button, so popups (OAuth sign-in, print dialogs, second
 *  windows) can always be closed or switched away from by the user; all follow
 *  XRandR resizes. Chromium draws its own frame; other windows get Breeze. */
const BROWSER_STACK_DAEMONS: { proc: string; command: string; waitAfter?: string }[] = [
  {
    proc: 'dbus-daemon',
    command: `rm -f '${DESKTOP_DBUS_SOCKET}'; exec dbus-daemon --session --nofork --nopidfile --address='unix:path=${DESKTOP_DBUS_SOCKET}' >/tmp/adf-browser/dbus.log 2>&1`,
    waitAfter: waitUntil(`[ -S '${DESKTOP_DBUS_SOCKET}' ]`),
  },
  {
    proc: 'Xtigervnc',
    // Stale lock/socket files survive container restarts (overlay /tmp) and
    // make the X server refuse to start — clear them first (only runs when down).
    command: 'rm -f /tmp/.X99-lock /tmp/.X11-unix/X99; exec Xtigervnc :99 -geometry 1440x900 -depth 24 -localhost -rfbport 5900 -SecurityTypes None -AlwaysShared >/tmp/adf-browser/xvnc.log 2>&1',
    // The WM exits if the display isn't up yet, and noVNC serves its static
    // page even with no VNC backend — wait for the X socket AND the rfb port.
    waitAfter: waitUntil("[ -S /tmp/.X11-unix/X99 ] && grep -qs ':170C ' /proc/net/tcp /proc/net/tcp6"),
  },
  // Containers provisioned before the desktop switch may still run matchbox or
  // icewm (daemons outlive Studio restarts); they must release the WM selection
  // first. Openbox exits quietly if they haven't — verify it is alive.
  { proc: 'openbox', command: `${DESKTOP_ENV}; pkill -x matchbox-window 2>/dev/null; pkill -x icewm 2>/dev/null; sleep 0.3; exec openbox >/tmp/adf-browser/wm.log 2>&1`, waitAfter: waitUntil(aliveTest('openbox')) },
  { proc: 'tint2', command: `${DESKTOP_ENV}; exec tint2 >/tmp/adf-browser/tint2.log 2>&1`, waitAfter: waitUntil(aliveTest('tint2')) },
  // Wallpaper + desktop right-click menu. pcmanfm is single-instance: file
  // manager windows opened later run inside this process.
  { proc: 'pcmanfm', command: `${DESKTOP_ENV}; exec pcmanfm --desktop --profile default >/tmp/adf-browser/pcmanfm.log 2>&1`, waitAfter: waitUntil(aliveTest('pcmanfm')) },
  { proc: 'websockify', command: 'exec websockify --web /usr/share/novnc 6080 localhost:5900 >/tmp/adf-browser/websockify.log 2>&1' },
]

/** Desktop packages: display server, window manager, panel, app menu, file
 *  manager, terminal, editor, appearance settings, icons, computer-use CLI tools
 *  (xrandr from x11-xserver-utils: the agent sets its own screen size). */
const DESKTOP_PACKAGES = ['tigervnc-standalone-server', 'novnc', 'websockify', 'dbus-x11', 'openbox', 'tint2', 'jgmenu', 'pcmanfm', 'lxterminal', 'mousepad', 'lxappearance', 'elementary-xfce-icon-theme', 'desktop-file-utils', 'xdotool', 'scrot', 'xclip', 'xterm', 'x11-xserver-utils']

/** Stock Debian rc.xml with: the flat Breeze theme; one virtual desktop (the
 *  stock four have no pager here — Ctrl+Alt+Right would land on an empty
 *  screen that looks like a crash); no reference to the absent debian-menu. */
const OPENBOX_RC_SED = `sed -e 's#<name>Clearlooks</name>#<name>Breeze-ob</name>#' -e 's#<number>4</number>#<number>1</number>#' -e '/debian-menu.xml/d' /etc/xdg/openbox/rc.xml > ${DESKTOP_CONFIG_DIR}/openbox/rc.xml`

/** Generated desktop files. Written only when this set changes (version stamp),
 *  so what the user changes through Desktop Preferences, tint2conf or
 *  LXAppearance survives until a Studio upgrade ships new defaults. */
const DESKTOP_CONFIG_FILES: [string, string | Buffer][] = [
  [`${DESKTOP_CONFIG_DIR}/openbox/menu.xml`, DESKTOP_OPENBOX_MENU],
  [`${DESKTOP_CONFIG_DIR}/tint2/tint2rc`, DESKTOP_TINT2RC],
  [`${DESKTOP_CONFIG_DIR}/jgmenu/jgmenurc`, DESKTOP_JGMENURC],
  [`${DESKTOP_CONFIG_DIR}/pcmanfm/default/desktop-items-0.conf`, DESKTOP_PCMANFM_ITEMS],
  [`${DESKTOP_CONFIG_DIR}/wallpaper.png`, gradientWallpaperPng(DESKTOP_WALLPAPER_TOP, DESKTOP_WALLPAPER_BOTTOM)],
  [`${DESKTOP_CONFIG_DIR}/gtk-3.0/settings.ini`, DESKTOP_GTK_SETTINGS],
  [`${DESKTOP_CONFIG_DIR}/libfm/libfm.conf`, DESKTOP_LIBFM_CONF],
  [`${DESKTOP_CONFIG_DIR}/lxterminal/lxterminal.conf`, DESKTOP_LXTERMINAL_CONF],
  ['/etc/fonts/local.conf', DESKTOP_FONTCONFIG],
  [`${DESKTOP_CONFIG_DIR}/mimeapps.list`, DESKTOP_MIMEAPPS],
  [`${DESKTOP_CONFIG_DIR}/apps.desktop`, desktopEntry('Applications', 'Application menu', 'jgmenu_run', 'start-here')],
  [`${DESKTOP_CONFIG_DIR}/browser.desktop`, DESKTOP_BROWSER_LAUNCHER],
  ['/usr/local/share/applications/adf-browser.desktop', DESKTOP_BROWSER_HANDLER],
  [`${DESKTOP_CONFIG_DIR}/files.desktop`, desktopEntry('Files', 'File manager', DESKTOP_FILES_COMMAND, 'system-file-manager')],
  [`${DESKTOP_CONFIG_DIR}/terminal.desktop`, desktopEntry('Terminal', 'Shell on the desktop', DESKTOP_TERMINAL_COMMAND, 'utilities-terminal')],
]
const DESKTOP_CONFIG_VERSION = createHash('sha1')
  .update(OPENBOX_RC_SED)
  .update(STOCK_CHROMIUM_ENTRY_SED)
  .update(DESKTOP_CONFIG_FILES.map(([path, content]) => `${path}\n${Buffer.isBuffer(content) ? content.toString('base64') : content}`).join('\n'))
  .digest('hex').slice(0, 12)
/** Printed by the prep when it (re)wrote the config, so the stack start can
 *  restart the panel/desktop and reconfigure the WM on an already-running desktop. */
const DESKTOP_CONFIG_UPDATED_MARK = 'desktop-config-updated'

/** Prep: state dirs, self-heal packages on containers provisioned pre-feature
 *  (or pre-desktop), then the desktop config when its version changed. Package
 *  install runs first — rc.xml derives from the stock Debian one (Alt+F4
 *  close, Alt+Tab, … keybindings). */
const BROWSER_STACK_PREP = [
  `mkdir -p /tmp/adf-browser ${BROWSER_PROFILE_DIR} /workspace /usr/local/share/applications ${['openbox', 'tint2', 'jgmenu', 'pcmanfm/default', 'gtk-3.0', 'libfm', 'lxterminal'].map((d) => `${DESKTOP_CONFIG_DIR}/${d}`).join(' ')}`,
  `{ missing=''; for pkg in ${DESKTOP_PACKAGES.join(' ')} tzdata fonts-noto-core fonts-noto-color-emoji fonts-dejavu-core; do dpkg-query -W -f='\${Status}' "$pkg" 2>/dev/null | grep -q 'install ok installed' || missing="$missing $pkg"; done; if [ -n "$missing" ]; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing; fi; }`,
  `if [ "$(cat ${DESKTOP_CONFIG_DIR}/.version 2>/dev/null)" != '${DESKTOP_CONFIG_VERSION}' ]; then ${[
    OPENBOX_RC_SED,
    STOCK_CHROMIUM_ENTRY_SED,
    ...DESKTOP_CONFIG_FILES.map(([path, content]) => shellWriteFile(path, content)),
    'update-desktop-database /usr/local/share/applications 2>/dev/null || true',
    `echo '${DESKTOP_CONFIG_VERSION}' > ${DESKTOP_CONFIG_DIR}/.version`,
    `echo ${DESKTOP_CONFIG_UPDATED_MARK}`,
  ].join(' && ')}; fi`,
].join(' && ')

/** Wait for the X display socket, then for noVNC to answer. */
const BROWSER_STACK_READY = 'i=0; while [ $i -lt 40 ]; do wget -q -T 2 -t 1 -O /dev/null http://127.0.0.1:6080/vnc.html 2>/dev/null && exit 0; i=$((i+1)); sleep 0.25; done; echo "noVNC not ready; see /tmp/adf-browser/*.log" >&2; exit 1'



/** Browser process comm names: chromium's comm is "chromium"/"chrome", firefox "firefox". */
const BROWSER_PROC_PATTERN = 'chromium|chrome|firefox'

/** Chromium's ARM64 libyuv SME path currently executes a non-streaming SVE
 *  instruction on SME-only CPUs (notably recent Apple Silicon through
 *  AppleHV), crashing renderers with SIGILL. Chromium under Podman's Rosetta
 *  cannot detect x86 SSE3, so the safe path is native ARM64 with SME masked
 *  from this process only. */
export interface BrowserRuntimeCompatibility {
  maskSme?: boolean
  reason?: 'arm64-sme-without-sve' | 'arm64-features-unknown'
}

export interface BrowserHostIdentity {
  timezone: string
  locale: string
}

/** Normalize host-provided identity hints before embedding them in a shell
 *  command or Chromium flag. Invalid/unknown values get stable fallbacks. */
export function normalizeBrowserHostIdentity(timezone?: string, locale?: string): BrowserHostIdentity {
  const safeTimezone = timezone && /^[A-Za-z0-9_+.-]+(?:\/[A-Za-z0-9_+.-]+)*$/.test(timezone)
    ? timezone
    : 'UTC'
  const safeLocale = locale && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale)
    ? locale
    : 'en-US'
  return { timezone: safeTimezone, locale: safeLocale }
}

export function selectBrowserRuntimeCompatibility(
  hostPlatform: NodeJS.Platform,
  podmanServerArch: string,
  cpuFeatures?: Iterable<string>,
): BrowserRuntimeCompatibility {
  if (hostPlatform !== 'darwin' || !/^(arm64|aarch64)$/i.test(podmanServerArch.trim())) return {}

  // Clearing a nonexistent SME capability is harmless, so use the shim when
  // feature discovery fails rather than risk a renderer crash.
  if (!cpuFeatures) {
    return { maskSme: true, reason: 'arm64-features-unknown' }
  }

  const features = new Set([...cpuFeatures].map((feature) => feature.toLowerCase()))
  if (features.has('sme') && !features.has('sve')) {
    return { maskSme: true, reason: 'arm64-sme-without-sve' }
  }
  return {}
}

const SME_MASK_LIBRARY = '/usr/local/lib/adf/libadf-no-sme.so'
const CHROMIUM_WRAPPER = '/usr/local/bin/chromium'
const SME_MASK_SOURCE = `#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <sys/auxv.h>
#define ADF_HWCAP2_SME (1UL << 23)
unsigned long getauxval(unsigned long type) {
  static unsigned long (*next_getauxval)(unsigned long);
  if (!next_getauxval) next_getauxval = dlsym(RTLD_NEXT, "getauxval");
  if (!next_getauxval) { errno = ENOENT; return 0; }
  unsigned long value = next_getauxval(type);
  return type == AT_HWCAP2 ? value & ~ADF_HWCAP2_SME : value;
}
`
const CHROMIUM_WRAPPER_SOURCE = `#!/bin/sh
export LD_PRELOAD="${SME_MASK_LIBRARY}\${LD_PRELOAD:+:$LD_PRELOAD}"
exec /usr/bin/chromium "$@"
`

/** Exercise a real Chromium renderer once per container run, before browser
 *  process watching begins. This catches architecture/loader failures without
 *  opening a transient noVNC tab in the Studio UI. */
const BROWSER_RENDERER_PROBE = `profile="$(mktemp -d /tmp/adf-browser-probe.XXXXXX)" || exit 1; trap 'rm -rf "$profile"' EXIT; timeout 25s env -u DISPLAY chromium --headless=new --no-sandbox --disable-dev-shm-usage --disable-gpu --no-first-run --user-data-dir="$profile" --dump-dom 'data:text/html,<title>adf-browser-ok</title><p>adf-browser-ok</p>' 2>/tmp/adf-browser/probe.log | grep -q 'adf-browser-ok'`

/** Resolve to true if nothing is bound to (host, port). */
function isHostPortFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = createServer()
    tester.once('error', () => resolve(false))
    tester.once('listening', () => tester.close(() => resolve(true)))
    tester.listen(port, host)
  })
}

/** Build a container name for an isolated agent: adf-{sanitized-name} */
/** What a workspace was prepared with. Another network limit or other packages need another start. */
const preparedAs = (agentId: string, packages: string[], rule: NetworkRule | undefined): string =>
  JSON.stringify([packages, networkRuleKey(agentId, rule)])

export function isolatedContainerName(agentName: string, agentId: string): string {
  const vm = firecrackerName(agentId)
  if (vm) return vm
  const safe = agentName.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 30)
  const shortId = agentId.slice(0, 8)
  return `adf-${safe || shortId}-${shortId}`
}

/** Return the workspace path inside a container.
 *  Isolated containers use /workspace/ directly.
 *  Shared container namespaces by agentId: /workspace/{agentId}/ */
export function containerWorkspacePath(isolated: boolean, agentId: string): string {
  return isolated ? '/workspace' : `/workspace/${agentId}`
}

/** Agent-scoped HOME for MCP server processes inside a container.
 *  In the SHARED container this keeps per-agent credential state
 *  (~/.config/..., token files) from clobbering across agents; isolated
 *  containers get the same rule for uniformity. Exported as HOME on every
 *  containerized MCP server spawn and auth preflight. */
export function containerAgentHome(isolated: boolean, agentId: string): string {
  return `${containerWorkspacePath(isolated, agentId)}/home`
}

export type ComputeEnvSettings = ReturnType<typeof readComputeSettings>

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS: ComputeEnvSettings = {
  containerPackages: ['python3-full', 'python3-pip', 'nftables', 'iproute2', 'git', 'curl', 'wget', 'jq', 'unzip', 'ca-certificates', 'openssh-client', 'procps', 'chromium', 'chromium-driver', 'fonts-liberation', 'fonts-noto-core', 'fonts-noto-color-emoji', 'fonts-dejavu-core', 'tzdata', 'libnss3', 'libatk-bridge2.0-0', 'libdrm2', 'libgbm1', 'libasound2', 'tigervnc-standalone-server', 'novnc', 'websockify', 'dbus-x11', 'openbox', 'tint2', 'jgmenu', 'pcmanfm', 'lxterminal', 'mousepad', 'lxappearance', 'elementary-xfce-icon-theme', 'desktop-file-utils', 'xdotool', 'scrot', 'xclip', 'xterm', 'x11-xserver-utils'],
  machineCpus: 2,
  machineMemoryMb: 2048,
  containerMemoryMb: DEFAULT_COMPUTE_SETTINGS.containerMemoryMb,
  containerImage: 'docker.io/library/node:20-slim',
}

export interface ContainerExecLogEntry {
  agentId?: string
  timestamp: number
  containerName: string
  command: string
  exitCode: number
  stdout: string   // truncated
  stderr: string   // truncated
  durationMs: number
}

const MAX_EXEC_LOG = 200
const LOG_TRUNCATE = 500

interface ExecResult {
  stdout: string
  stderr: string
  code: number
  /** True when the exec was killed by its own timeout (not a real failure). */
  timedOut: boolean
}

const SETUP_STEPS: ReadonlySet<string> = new Set(['install', 'machine_init', 'machine_start', 'check'])

const boundedInt = (value: unknown, max: number): number | null => {
  const n = numeric(value)
  return n !== undefined && Number.isInteger(n) && n > 0 && n <= max ? n : null
}

export interface HostCapacity {
  memoryMb: number
  cpus: number
}

const hostCapacity = (): HostCapacity => ({
  memoryMb: Math.floor(totalmem() / (1024 * 1024)),
  cpus: Math.max(1, hostCpus().length),
})

/**
 * Podman machine size from settings. The settings store is untyped, so a
 * missing, non-numeric, non-positive or larger-than-this-host value falls
 * back to the default rather than reaching `podman machine init` as
 * `--memory abc` or `--memory 99999999`.
 */
export function machineSize(
  cfg: Pick<ComputeEnvSettings, 'machineMemoryMb' | 'machineCpus'>,
  host: HostCapacity = hostCapacity(),
): { memoryMb: number; cpus: number } {
  return {
    memoryMb: boundedInt(cfg.machineMemoryMb, host.memoryMb) ?? DEFAULT_SETTINGS.machineMemoryMb,
    cpus: boundedInt(cfg.machineCpus, host.cpus) ?? DEFAULT_SETTINGS.machineCpus,
  }
}

const MIB = 1024 * 1024
/**
 * Podman has no way to clear a memory limit on an existing container:
 * `--memory -1` is refused as a negative size and `--memory 0` leaves the
 * limit as it was. A limit the kernel cannot reach is the equivalent. The
 * swap value is larger so that swap stays unlimited too.
 */
const LIFTED_MEMORY = '4611686018427387904' // 2^62; a JS number would print it rounded
const LIFTED_MEMORY_SWAP = '9223372036854771712' // 2^63 - one page

/** The cap in MB, 0 for none; an invalid setting gets the default. */
function containerMemoryLimitMb(value: unknown): number {
  const mb = effectiveContainerMemoryMb(value)
  if (mb !== null) return mb
  console.warn(`[Compute] containerMemoryMb ${JSON.stringify(value)} is not 0 or a whole number from ${CONTAINER_MEMORY_MIN_MB} to ${CONTAINER_MEMORY_MAX_MB}; using ${DEFAULT_COMPUTE_SETTINGS.containerMemoryMb} MB`)
  return DEFAULT_COMPUTE_SETTINGS.containerMemoryMb
}

/** Memory args for every ADF-managed container. An equal `--memory-swap` means no swap on top. */
export function containerMemoryArgs(cfg: Pick<ComputeEnvSettings, 'containerMemoryMb'>): string[] {
  const mb = containerMemoryLimitMb(cfg.containerMemoryMb)
  return mb > 0 ? ['--memory', `${mb}m`, '--memory-swap', `${mb}m`] : []
}

/** The `podman update` args for a container at `currentBytes`, or null when it is in line. */
export function containerMemoryUpdateArgs(
  currentBytes: number,
  cfg: Pick<ComputeEnvSettings, 'containerMemoryMb'>,
): string[] | null {
  const mb = containerMemoryLimitMb(cfg.containerMemoryMb)
  if (mb === 0) {
    const limited = currentBytes > 0 && currentBytes < Number(LIFTED_MEMORY)
    return limited ? ['--memory', LIFTED_MEMORY, '--memory-swap', LIFTED_MEMORY_SWAP] : null
  }
  return currentBytes === mb * MIB ? null : containerMemoryArgs({ containerMemoryMb: mb })
}

const PODMAN_MISS_TTL_MS = 60_000

let machineCwd: Promise<string | undefined> | null = null

/**
 * Working directory for a podman call. On Windows, `podman machine ssh` (the
 * clock check) leaves a file literally named `NUL` in its working directory:
 * the ssh client podman runs writes the VM's host key to its null
 * known-hosts path as a real file. `machine` subcommands run from a private
 * temp directory so the file lands there, not in Studio's or the daemon's
 * cwd (a user's folder, the install dir). Undefined = inherit.
 */
export function podmanCwd(args: string[], platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  if (platform !== 'win32' || args[0] !== 'machine') return Promise.resolve(undefined)
  machineCwd ??= (async () => {
    const dir = join(tmpdir(), 'adf-podman-machine')
    try {
      await fsp.mkdir(dir, { recursive: true })
      return dir
    } catch (err) {
      machineCwd = null
      console.warn(`[Compute] Could not create ${dir}; podman machine commands run in the current directory:`, err instanceof Error ? err.message : err)
      return undefined
    }
  })()
  return machineCwd
}

export interface ContainerShutdownPlan {
  stop: string[]
  keep: LeftRunningContainer[]
}

/**
 * Which running containers a runtime's shutdown may stop. Anything another
 * live runtime claims stays; so does anything not ours while a live
 * runtime's claims are unreadable. The rest stops: our own containers, and
 * unclaimed ones (a crashed runtime's orphans, pre-registry runtimes), which
 * is what every shutdown did before the registry.
 */
export function planContainerShutdown(
  running: string[],
  own: ReadonlySet<string>,
  others: OtherComputeUsers,
): ContainerShutdownPlan {
  const plan: ContainerShutdownPlan = { stop: [], keep: [] }
  for (const name of running) {
    const holders = others.claims.get(name)
    if (holders?.length) plan.keep.push({ name, holders, reason: `used by ${holders.join(', ')}` })
    else if (others.unreadable.length > 0 && !own.has(name)) {
      plan.keep.push({ name, holders: [], reason: `owner unknown: unreadable container claims of ${others.unreadable.join(', ')}` })
    } else plan.stop.push(name)
  }
  return plan
}

export interface PodmanServiceOptions {
  /** Container user registry; defaults to the process-wide one (compute-users.ts). */
  computeUsers?: ComputeUsers
  networks: AgentNetworks
}

export class PodmanService extends EventEmitter {
  // Embedded Studio attaches owner settings after constructing the service.
  private admission?: IsolatedCompute
  private get isolated(): IsolatedCompute {
    return this.admission ??= new IsolatedCompute(
      name => this.isIdle(name),
      name => this.stopContainer(name),
      async name => {
        if (!this._computeUsers?.own().has(name)) return false
        if (this.record(name).phase?.phase === 'ready') return true
        // A timeout does not prove the container is gone. Keep the claim
        // until Podman confirms a stop or a missing container.
        const bin = await this.findPodman()
        if (!bin) return true
        const result = await this.execStatus(bin, ['container', 'inspect', name, '--format', '{{.State.Running}}'])
        const gone = result.code === 0
          ? result.stdout.trim() === 'false'
          : /no such container|no container with name or ID .* found/i.test(result.stderr)
        if (!gone) return true
        await this.computeUsers.release([name])
        return false
      },
    )
  }
  private readonly images = new PodmanImages()
  /** Per container name: all this runtime remembers about it. */
  private readonly _records = new Map<string, ContainerRecord>()
  private status: ComputeEnvStatus = 'stopped'
  private podmanBin: string | null = null
  /** Shared in-flight probe, so concurrent callers run one probe between them. */
  private podmanProbe: Promise<string | null> | null = null
  /** When a probe last found no Podman; misses are cached for PODMAN_MISS_TTL_MS. */
  private podmanMissAt = 0
  private activeAgentIds = new Set<string>()
  private stopTimer: ReturnType<typeof setTimeout> | null = null
  private errorMessage?: string
  private _getSettings: () => ComputeEnvSettings = () => DEFAULT_SETTINGS
  /** Recent compute_exec command history for the detail view. */
  private _execLog: ContainerExecLogEntry[] = []
  /** Podman CPU compatibility decision is stable for the lifetime of the VM/app. */
  private _browserCompatibilitySelection: Promise<BrowserRuntimeCompatibility> | null = null
  /** Memoized shared-container bring-up. Cleared when a call fails or the
   *  container is observed dead so recovery re-runs the full path. */
  private _sharedRunning: Promise<void> | null = null
  /** True once _sharedRunning settled successfully. invalidateContainer only
   *  clears a SETTLED memo: dead-container stderr observed while bring-up is
   *  still in flight (execs against the old run racing the restart) must not
   *  clear the pending promise — a second ensureRunning would then launch a
   *  duplicate concurrent startShared and hit a name conflict. */
  private _sharedRunningSettled = false
  private _memoryController: boolean | null = null
  /** Shutdown latch: once set, ensure* calls reject fast so teardown cannot
   *  race a container resurrection. */
  private _shuttingDown = false
  /** First `machine list` of a session gets a long timeout (VM wake latency);
   *  once one has completed, subsequent ones use the quick timeout. */
  private _machineListChecked = false
  /** In-flight bring-ups besides the records' `starting` (for pendingStarts()). */
  private _inFlightStarts = new Set<Promise<unknown>>()
  /** Last time the machine clock was compared against the host (0 = never). */
  private _clockCheckedAt = 0

  /** stderr signatures that mean the target container is gone/dead. */
  private static readonly DEAD_CONTAINER_RE = /is not running|no such container|container state improper/i

  /** Which containers this runtime uses, visible to other runtimes on the
   *  machine so their shutdown leaves them running. Created on first use. */
  private _computeUsers: ComputeUsers | null

  private readonly networks: AgentNetworks

  constructor(opts: PodmanServiceOptions) {
    super()
    this.networks = opts.networks
    this._computeUsers = opts.computeUsers ?? null
  }

  /** What the last stop left running for other runtimes (getStatus().leftRunning). */
  private _leftRunning: LeftRunningContainer[] = []

  private record(name: string): ContainerRecord {
    let record = this._records.get(name)
    if (!record) this._records.set(name, record = new ContainerRecord())
    return record
  }

  private get computeUsers(): ComputeUsers {
    this._computeUsers ??= processComputeUsers()
    return this._computeUsers
  }

  // Typed event helpers
  override on<K extends keyof PodmanServiceEvents>(event: K, listener: PodmanServiceEvents[K]): this {
    return super.on(event, listener)
  }
  override emit<K extends keyof PodmanServiceEvents>(event: K, ...args: Parameters<PodmanServiceEvents[K]>): boolean {
    return super.emit(event, ...args)
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  getStatus(): ComputeEnvInfo {
    return {
      ...(activePolicy().workspace === 'private' ? { privateByDefault: true } : {}),
      status: this.status,
      containerName: SHARED_CONTAINER,
      activeAgents: [...this.activeAgentIds],
      error: this.errorMessage,
      ...(this._leftRunning.length > 0 ? { leftRunning: this._leftRunning } : {}),
    }
  }

  /**
   * Other live runtimes using a container ("daemon pid 4242"), for a
   * confirmation that is about to stop or remove it anyway (destroy, rebuild).
   */
  async containerUsers(name: string = SHARED_CONTAINER): Promise<string[]> {
    return (await this.computeUsers.others()).claims.get(name) ?? []
  }

  isRunning(): boolean {
    return this.status === 'running'
  }

  /**
   * Set a callback that returns the current compute settings from the settings service.
   * Called lazily on each ensureRunning() so the latest settings are always used.
   */
  setSettingsAccessor(fn: () => ComputeEnvSettings): void {
    this._getSettings = fn
  }

  /**
   * Resolve the podman binary path (cached after first call).
   * Returns null if Podman is not installed. A miss is cached briefly: the
   * probe spawns wsl/where/podman, and without Podman every compute call
   * would re-run it. setup() clears the miss so a fresh install is seen.
   */
  async findPodman(): Promise<string | null> {
    if (this.podmanBin) return this.podmanBin
    if (Date.now() - this.podmanMissAt < PODMAN_MISS_TTL_MS) return null
    this.podmanProbe ??= checkPodmanAvailability().then((info) => {
      if (info.available && info.binPath) this.podmanBin = info.binPath
      else this.podmanMissAt = Date.now()
      return this.podmanBin
    }).finally(() => { this.podmanProbe = null })
    return this.podmanProbe
  }

  /**
   * Ensure the shared container is running.
   * Handles: machine init (macOS/Windows), image pull, container create & start.
   * Memoized process-wide: called per MCP server per agent, so after the first
   * success it makes no podman call while the container's memory limit is in
   * line; a changed setting or failed apply is synced here. The memo is cleared
   * on failure and whenever the container is observed dead (stop/exec error),
   * so recovery re-runs the full bring-up.
   */
  ensureRunning(): Promise<void> {
    if (this._shuttingDown) return Promise.reject(new Error('Compute environment is shutting down'))
    if (this._sharedRunning) return this._sharedRunningSettled ? this.syncMemoryLimit(SHARED_CONTAINER) : this._sharedRunning
    this._sharedRunningSettled = false
    const tracked = this.startShared().then(
      () => {
        if (this._sharedRunning === tracked) this._sharedRunningSettled = true
      },
      (err) => {
        if (this._sharedRunning === tracked) {
          this._sharedRunning = null
          this._sharedRunningSettled = false
        }
        throw err
      },
    )
    this._sharedRunning = tracked
    this.trackStart(tracked)
    return tracked
  }

  /**
   * Latch shutdown: all subsequent ensureRunning/ensureIsolatedRunning calls
   * reject fast with a clear error, so nothing can resurrect containers while
   * the app quits. Already-in-flight bring-ups are unaffected — await
   * pendingStarts() to drain them before stopAll().
   */
  beginShutdown(): void {
    this._shuttingDown = true
    for (const { run } of this._records.values()) {
      run.relay?.close()
      run.desktopTunnel?.close()
      run.desktopTunnel = undefined
    }
    this.isolated.shutdown()
  }

  private async startShared(): Promise<void> {
    const bin = await this.findPodman()
    if (!bin) {
      this.setStatus('not_installed', 'Podman is not installed')
      throw new Error(
        'Podman is not installed (or not on PATH). Containers need Podman: your principal can install it ' +
        'from https://podman.io/docs/installation (macOS: `brew install podman`), then start the compute ' +
        'environment in ADF Studio → Settings → Compute. Container-free alternatives: HTTP-transport MCP ' +
        'servers, or host execution (agent compute.host_access plus the Studio "Host access" switch).',
      )
    }

    this._leftRunning = []
    this.setStatus('starting')
    // Claimed before the container exists, so another runtime's shutdown
    // racing this start leaves it running.
    await this.computeUsers.claim(SHARED_CONTAINER)

    try {
      await this.ensureMachine(bin)
      await this.ensureContainerRunning(bin, SHARED_CONTAINER, { kind: 'shared' })
      await this.applyPeerFirewall(bin, SHARED_CONTAINER)
      this.setStatus('running')
      await this.syncMemoryLimit(SHARED_CONTAINER)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.setStatus('error', msg)
      throw err
    }
  }

  /** Track an in-flight bring-up for pendingStarts(). */
  private trackStart(p: Promise<unknown>): void {
    this._inFlightStarts.add(p)
    const done = () => { this._inFlightStarts.delete(p) }
    p.then(done, done)
  }

  /**
   * Resolves once no container/machine starts are in flight. The daemon host
   * awaits this before a single stopAll() so shutdown cannot race a start.
   */
  async pendingStarts(): Promise<void> {
    // Bounded loop: each iteration waits for everything currently in flight,
    // then yields so .finally() cleanup can clear what settled.
    for (let i = 0; i < 50; i++) {
      const pending: Promise<unknown>[] = [
        ...[...this._records.values()].flatMap((r) => r.starting ?? []),
        ...this._inFlightStarts,
      ]
      if (pending.length === 0) return
      await Promise.allSettled(pending)
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  /** The container's run ended, so the next ensure starts from nothing. Only a
   *  SETTLED shared memo is cleared — dead-container signatures arriving while
   *  a bring-up is still pending belong to the previous container run. */
  private invalidateContainer(name: string): void {
    if (name === SHARED_CONTAINER && this._sharedRunningSettled) {
      this._sharedRunning = null
      this._sharedRunningSettled = false
    }
    this.record(name).endRun()
    this.clearMemorySync(name, true)
  }

  /** Invalidate cached state when an exec result shows the container is dead. */
  private noteContainerExec(name: string, result: { code: number; stderr: string }): void {
    if (result.code !== 0 && PodmanService.DEAD_CONTAINER_RE.test(result.stderr)) {
      this.invalidateContainer(name)
      // Only when nothing is bringing it up: an exec racing a create/start
      // must not overwrite the in-flight phase.
      const { phase: known, starting } = this.record(name)
      if (known?.phase === 'ready' || known?.phase === 'stopped' || !known) {
        if (!starting) this.isolated.forget(name)
        this.setPhase(name, /no such container/i.test(result.stderr) ? 'absent' : 'stopped')
      }
    }
  }

  /** Record a phase transition and tell listeners (the Computer tab, the
   *  container list) when it actually changed. */
  private setPhase(name: string, phase: ContainerPhase, detail?: string, agentId?: string): void {
    if (name.startsWith(sparePrefix)) return
    const record = this.record(name)
    const prev = record.phase
    const nextAgentId = agentId ?? prev?.agentId
    if (prev && prev.phase === phase && prev.detail === detail) return
    record.phase = { phase, detail, agentId: nextAgentId }
    this.emit('container-phase', { containerName: name, phase, detail, agentId: nextAgentId, timestamp: Date.now() })
  }

  /** True when podman stderr says the target container is gone or not running. */
  static isDeadContainerError(stderr: string): boolean {
    return PodmanService.DEAD_CONTAINER_RE.test(stderr)
  }

  /**
   * Whether the shared container was provisioned before (running or stopped).
   * Starting it then is local; creating it may download a machine image, a
   * base image and apt packages, which only first use should trigger.
   */
  async sharedContainerExists(): Promise<boolean> {
    const { phase } = await this.containerPhase(SHARED_CONTAINER)
    return phase !== 'absent' && phase !== 'failed'
  }

  /**
   * Lifecycle phase of a managed container. In-flight bring-ups and recorded
   * failures answer from memory; otherwise one inspect settles it and the
   * answer is cached until an exec or lifecycle call observes a change.
   */
  async containerPhase(name: string): Promise<ContainerPhaseInfo> {
    // Memory answers for every phase the service itself drove; only an
    // unknown or absent name pays for an inspect (absent is cheap to be wrong
    // about — a bring-up on a container that exists after all reuses it).
    const known = this.record(name).phase
    if (known && known.phase !== 'absent') return { phase: known.phase, detail: known.detail }
    const bin = await this.findPodman()
    if (!bin) return { phase: 'absent', detail: 'Podman is not available' }
    const inspect = await this.execStatus(bin, ['container', 'inspect', name, '--format', '{{.State.Running}}'])
    const phase: ContainerPhase = inspect.code !== 0 ? 'absent' : inspect.stdout.trim() === 'true' ? 'ready' : 'stopped'
    this.setPhase(name, phase)
    return { phase }
  }

  private async isIdle(name: string): Promise<boolean> {
    const { run } = this.record(name)
    if (!this.computeUsers.own().has(name) || run.stackStarted || run.stackStarting) return false
    const bin = await this.requirePodman()
    const vm = isFirecracker(name)
    const relay = run.relay
    if (relay?.busy) return false
    const top = await this.execStatus(bin, vm ? ['exec', name, ...vmClient, 'idle', ...(relay ? [String(relay.pid)] : [])] : ['top', name, 'pid', 'comm', 'args'])
    if (top.code !== 0) {
      this.noteContainerExec(name, top)
      return false
    }
    if (vm ? top.stdout !== 'idle' : !onlyKeepalive(top.stdout, relay?.pid)) return false
    const others = await this.computeUsers.others()
    return !relay?.busy && !others.unreadable.length && !others.claims.has(name)
  }

  /** Protect the complete operation, including file staging and setup, from idle shutdown. */
  useIsolated<T>(name: string, work: () => Promise<T>): Promise<T> {
    return this.isolated.use(name, work)
  }

  /** A loaded agent need never have used Podman. Do not start or stop
   * anything on its behalf unless this runtime actually acquired it. */
  async releaseIsolated(agentName: string, agentId: string): Promise<void> {
    const name = isolatedContainerName(agentName, agentId)
    this.isolated.cancel(name)
    await this.record(name).starting?.catch(() => {})
    // Reloading the agent retries a failed setup. The failure stays recorded
    // for the container list until a setup succeeds or the row is removed.
    if (this.record(name).phase?.phase === 'failed') this.setPhase(name, 'absent')
    if (!this._computeUsers?.own().has(name)) return
    const others = await this.computeUsers.others()
    if (others.unreadable.length || others.claims.has(name)) {
      this.forgetContainerRunState(name)
      await this.computeUsers.release([name])
      return
    }
    await this.stopIsolated(agentName, agentId)
  }

  /** First use must also claim and prepare a container found already running.
   *  A desktop that failed to start is not retried by every command: opening
   *  the Computer tab or a browser server does that. */
  isPrepared(name: string, agentId: string, packages: string[], display: boolean): boolean {
    const { run } = this.record(name)
    return !run.relay?.signal.aborted && run.prepared === preparedAs(agentId, packages, this.networks.get(agentId)) && (!display || run.desktopRequested)
  }

  /** Whether a container this runtime prepared is still up. Asks Podman, since
   *  a container can die without this runtime seeing it. */
  private async isPreparedRunning(name: string, agentId: string, packages: string[]): Promise<boolean> {
    if (this.record(name).phase?.phase !== 'ready' || !this.isPrepared(name, agentId, packages, false)) return false
    const bin = await this.requirePodman()
    const running = await this.execStatus(bin, ['container', 'inspect', name, '--format', '{{.State.Running}}'])
    if (running.code !== 0 || running.stdout.trim() !== 'true') return false
    // A VM's supervisor can outlive its guest.
    if (isFirecracker(name) && !await readyVm(this.runner(bin), name, vmNetwork(this.record(name).network)).then(() => true, () => false)) return false
    await this.syncMemoryLimit(name)
    return true
  }

  private runner(bin: string) {
    return (args: string[], timeout?: number, signal?: AbortSignal) => this.exec0(bin, args, timeout, signal)
  }

  private async poolRecipe(bin: string, vm: boolean): Promise<string> {
    if (vm) return JSON.stringify([firecrackerImage(), vmMonitor(), vmNetwork(undefined), this._getSettings().containerMemoryMb])
    const cfg = this._getSettings()
    const base = cfg.containerImage || DEFAULT_SETTINGS.containerImage
    const image = await this.execStatus(bin, ['image', 'inspect', '--format', '{{.Id}}', base])
    if (image.code || !image.stdout) throw new Error('Cold image required')
    return JSON.stringify([base, image.stdout, cfg.containerPackages, cfg.containerMemoryMb])
  }

  private async prewarm(bin: string, vm: boolean): Promise<void> {
    if (!this.isolated.pool.limit || this._shuttingDown) return
    try {
      const recipe = await this.poolRecipe(bin, vm)
      await this.isolated.prewarm(recipe, async name => {
        await this.computeUsers.claim(name)
        try {
          await this.ensureContainerRunning(bin, name, { kind: 'agent', agentName: '', agentId: '' }, vm)
          if (!vm) await this.applyPeerFirewall(bin, name)
          if (recipe !== await this.poolRecipe(bin, vm)) throw new Error('Compute settings changed during prewarm')
        } finally {
          // A claimed spare is renamed, so this name is never used again.
          this._records.delete(name)
        }
      })
    } catch (err) {
      console.warn('[Compute] Could not prepare a spare', err)
    }
  }

  private async claimSpare(bin: string, spare: Spare, name: string, owner: AgentOwner, assignable: boolean): Promise<void> {
    const run = this.runner(bin)
    let claimed = false
    try {
      // A failed speculative boot cannot block demand for a different
      // backend. Discard it before starting cold on the selected backend.
      if (!assignable || !spare.recipe || !await spare.ready.then(() => true, () => false)) return
      const recipe = await this.poolRecipe(bin, isFirecracker(name)).catch(() => undefined)
      if (spare.recipe !== recipe) return
      await this.isolated.pool.assign(run, spare, name, owner)
      claimed = true
    } finally {
      if (!claimed) await this.isolated.pool.discard(run, spare)
      await this.computeUsers.release([spare.name])
    }
  }

  async ensureIsolatedRunning(agentName: string, agentId: string, pipPackages: string[] = [], agentFilePath?: string, browserEnabled = true): Promise<void> {
    if (this._shuttingDown) throw new Error('Compute environment is shutting down')
    const name = isolatedContainerName(agentName, agentId)
    const vm = isFirecracker(name)
    const network = this.networks.get(agentId)
    if (vm) {
      firecrackerImage()
      vmMonitor()
      vmNetwork(network)
    }
    const record = this.record(name)
    // A start for another limit finishes first. Then this one replaces its container.
    if (record.starting && networkRuleKey(agentId, record.network) !== networkRuleKey(agentId, network)) await record.starting.catch(() => {})
    record.network = network
    await this.isolated.use(name, async () => {
      // Only a real start takes a place in the queue: an MCP reconnect must
      // not wait for other agents' first-time setups.
      const ready = !record.starting && await this.isPreparedRunning(name, agentId, pipPackages)
      if (!record.starting && !ready) {
        record.starting = this.isolated.start(name, async takeSpare => {
          const bin = await this.requirePodman()
          this._leftRunning = []
          const owner: AgentOwner = { kind: 'agent', agentId, agentName }
          await this.computeUsers.claim(name)
          await this.ensureMachine(bin)
          // A restart always keeps its original disk: only a confirmed absence
          // can consume a new environment. A rebuild asked for current
          // packages, which a waiting spare may not have.
          const assignable = !network && (vm || !record.rebuilding)
            && await isNewEnvironment(this.runner(bin), name).catch(() => false)
          const spare = takeSpare(assignable)
          if (spare) await this.claimSpare(bin, spare, name, owner, assignable)
          await this.ensureContainerRunning(bin, name, owner, vm)
          if (!vm && !network) await this.applyPeerFirewall(bin, name)
          await this.syncMemoryLimit(name)
          const run = record.run
          await ensureNetworkRelay(run, network, bin, name, () => !this._shuttingDown && run === record.run)
          await this.ensurePipPackages(bin, name, pipPackages)
          record.run.prepared = preparedAs(agentId, pipPackages, network)
          if (!network && this.isolated.pool.limit) this.trackStart(this.prewarm(bin, vm))
        }).catch(err => {
          // A transient image pull or machine failure leaves no setup in
          // flight. Allow the next demand to retry, preserving rebuild errors.
          const phase = record.phase?.phase
          if (phase === 'provisioning' || phase === 'starting') record.phase = undefined
          throw err
        }).finally(() => { record.starting = undefined })
      }
      await record.starting
      if (browserEnabled) {
        this.kickBrowserReady(name)
        if (agentFilePath && !record.watcher) this.startBrowserWatch(name, { agentId, agentName, agentFilePath })
      }
    })
  }

  /** Open the Computer tab immediately. The viewer follows phase events
   * while a cold start or package installation runs in the background. */
  requestDesktop(agentName: string, agentId: string, packages: string[], filePath?: string): void {
    const name = isolatedContainerName(agentName, agentId)
    const record = this.record(name)
    if (record.phase?.phase === 'failed' || this.isPrepared(name, agentId, packages, true)) return
    if (!record.starting) this.setPhase(name, 'starting', 'Starting the computer', agentId)
    void this.ensureIsolatedRunning(agentName, agentId, packages, filePath).catch(err => {
      if (record.phase?.phase !== 'failed') {
        this.setPhase(name, 'stopped', err instanceof Error ? err.message : String(err), agentId)
      }
    })
  }

  /** Environment overrides for browser-launching MCP servers. Existing
   *  containers may predate the wrapper path in their immutable Config.Env,
   *  so transports apply these values per exec session. */
  async getBrowserRuntimeEnv(containerName?: string): Promise<Record<string, string>> {
    const bin = await this.requirePodman()
    const compatibility = containerName && isFirecracker(containerName) ? null : await this.getBrowserRuntimeCompatibility(bin)
    const identity = this.getBrowserHostIdentity()
    const env: Record<string, string> = {
      PLAYWRIGHT_MCP_CDP_ENDPOINT: `http://127.0.0.1:${BROWSER_CDP_PORT}`,
      TZ: identity.timezone,
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
    }
    if (compatibility?.maskSme) {
      env.PUPPETEER_EXECUTABLE_PATH = CHROMIUM_WRAPPER
      env.CHROME_BIN = CHROMIUM_WRAPPER
    }
    return env
  }

  /**
   * Lazily bring up the visible browser stack (renderer probe, Xvnc/noVNC
   * daemons, managed Chromium) in a container. Kicked off in the background
   * when a browser-enabled container starts; await it only from paths that
   * actually need the browser (e.g. before surfacing a viewer tab). MCP spawn
   * paths must NOT await this — it can take tens of seconds on first run.
   */
  browserReady(containerName: string): Promise<void> {
    const { run } = this.record(containerName)
    if (isFirecracker(containerName) && (run.prepared === undefined || this._shuttingDown)) {
      return Promise.reject(new Error('Start the agent before opening its VM desktop.'))
    }
    if (run.desktop) return run.desktop
    run.desktopRequested = true
    const tracked = (async () => {
      const bin = await this.requirePodman()
      // On nested KVM a second cold launch for the host compatibility
      // probe can exceed the startup budget. Check the managed CDP endpoint.
      if (!isFirecracker(containerName)) await this.verifyBrowserRuntime(bin, containerName)
      await this.ensureBrowserStack(containerName)
    })().catch((err) => {
      run.desktop = undefined
      throw err
    })
    run.desktop = tracked
    return tracked
  }

  /** Fire-and-forget browser bring-up off the awaited container-start path. */
  private kickBrowserReady(containerName: string): void {
    this.browserReady(containerName).catch((err) => {
      console.warn(`[Compute] Background browser bring-up failed in ${containerName}:`, err instanceof Error ? err.message : err)
    })
  }

  /** This runtime stopped using the container: end its run, idle timer and
   *  browser watch. Every stop path calls this. */
  private forgetContainerRunState(name: string): void {
    this.isolated.forget(name)
    this.clearRunCaches(name)
  }

  private clearRunCaches(name: string): void {
    this.stopBrowserWatch(name)
    this.invalidateContainer(name)
  }

  async stopIsolated(agentName: string, agentId: string): Promise<void> {
    const name = isolatedContainerName(agentName, agentId)
    this.forgetContainerRunState(name)
    const bin = await this.findPodman()
    if (!bin) return
    try { await this.podmanStop(bin, name) } catch { /* ok */ }
    this.setPhase(name, 'stopped', undefined, agentId)
    await this.computeUsers.release([name])
  }

  private podmanStop(bin: string, name: string) {
    if (isFirecracker(name)) return stopVm(this.runner(bin), name)
    return this.exec0(bin, ['stop', '-t', '5', name], STOP_EXEC_TIMEOUT_MS)
  }

  /** Destroy an isolated container completely. */
  async destroyIsolated(agentName: string, agentId: string): Promise<void> {
    await this.stopIsolated(agentName, agentId)
    const name = isolatedContainerName(agentName, agentId)
    await this.destroyContainer(name)
  }

  /**
   * List all adf-mcp containers (shared + isolated) with their status.
   */
  async listContainers(): Promise<ContainerSummary[]> {
    const bin = await this.findPodman()
    if (!bin) return []

    // JSON, not a Go template: `{{.Labels}}` renders a Go map
    // (`map[io.adf.managed:true ...]`), which no delimiter-splitting survives,
    // and agent names legitimately contain spaces and separator characters.
    const result = await this.execStatus(bin, ['ps', '-a', '--filter', 'name=adf-', '--format', 'json'])
    if (result.code !== 0 || !result.stdout.trim()) return []

    let rows: any[]
    try {
      const parsed = JSON.parse(result.stdout)
      rows = Array.isArray(parsed) ? parsed : []
    } catch {
      console.warn('[Compute] Could not parse container list JSON')
      return []
    }

    await Promise.all(rows.map(async row => {
      const token = row?.Labels?.[spareLabel]
      if (!token) return
      const owner = await spareOwner(token, String(row.Names?.[0] ?? row.Name ?? ''))
      if (owner) {
        row.Labels['io.adf.agent-id'] = owner.agentId
        row.Labels['io.adf.agent-name'] = owner.agentName
      }
    }))
    const summaries = rows.flatMap((row): ContainerSummary[] => {
      const name = String(row?.Names?.[0] ?? row?.Name ?? '').trim()
      if (!name) return []
      const labels: Record<string, string> = row?.Labels && typeof row.Labels === 'object' ? row.Labels : {}
      const managed = labels['io.adf.managed'] === 'true'
      const kind = labels['io.adf.kind']
      // Managed containers created before the current isolation feature set.
      const limit = readNetworkRuleKey(labels[NETWORK_RULE_LABEL]).split(':')[0]
      const outdated = managed && limit === 'none' && !isFirecracker(name) && labels[PEER_ISOLATION_LABEL] !== PEER_ISOLATION_VERSION
      const state = String(row?.State ?? '').trim() || 'unknown'
      return [{
        id: String(row?.Id ?? name).slice(0, 12),
        ...(limit !== 'none' && { restrictedNetwork: limit, networkRule: labels[NETWORK_RULE_LABEL] }),
        ...(isFirecracker(name) && { vmMonitor: labels['io.adf.backend'], vmNetwork: labels['io.adf.network'] }),
        name,
        status: String(row?.Status ?? '').trim() || state,
        state,
        running: state === 'running',
        image: String(row?.Image ?? '').trim(),
        createdAt: containerCreatedAt(row),
        managed,
        scope: (managed ? (kind === 'shared' ? 'shared' : 'dedicated') : 'legacy') as ContainerSummary['scope'],
        agentId: labels['io.adf.agent-id'],
        agentName: labels['io.adf.agent-name'],
        outdated,
      }]
    })

    // A failed create+provision removed its container, so `ps` cannot show
    // it; the failure row is what lets the user see what happened and retry.
    const present = new Set(summaries.map((c) => c.name))
    for (const [name, { failure }] of this._records) {
      if (!failure || present.has(name)) continue
      summaries.push({
        id: name,
        name,
        status: 'Setup failed',
        state: 'failed',
        running: false,
        image: failure.image,
        createdAt: new Date(failure.at).toISOString(),
        managed: true,
        scope: failure.identity.kind === 'shared' ? 'shared' : 'dedicated',
        agentId: failure.identity.kind === 'agent' ? failure.identity.agentId : undefined,
        agentName: failure.identity.kind === 'agent' ? failure.identity.agentName : undefined,
        error: failure.message,
      })
    }
    return summaries
  }

  /**
   * Ensure the workspace directory for an agent exists in the given container.
   * For isolated containers, workspacePath should be '/workspace'.
   * For shared containers, '/workspace/{agentId}'.
   */
  async ensureWorkspace(containerName: string, workspacePath: string): Promise<void> {
    const record = this.record(containerName)
    const { run } = record
    const existing = run.workspaces.get(workspacePath)
    if (existing) return existing
    const pending = this.requirePodman().then(async bin => {
      const result = await this.exec0(bin, containerExec(containerName, ['mkdir', '-p', workspacePath]))
      // The answer is about a run that has ended.
      if (record.run !== run) return
      this.noteContainerExec(containerName, result)
      if (result.code !== 0) run.workspaces.delete(workspacePath)
    }).catch((error: unknown) => {
      run.workspaces.delete(workspacePath)
      throw error
    })
    run.workspaces.set(workspacePath, pending)
    return pending
  }

  /**
   * Register an agent as using the compute environment.
   * Creates its workspace directory inside the container.
   */
  async registerAgent(agentId: string): Promise<void> {
    if (this.activeAgentIds.has(agentId)) return

    // Cancel pending stop
    if (this.stopTimer) {
      clearTimeout(this.stopTimer)
      this.stopTimer = null
    }

    this.activeAgentIds.add(agentId)

    // Create workspace directory inside container (cached per container run)
    await this.ensureWorkspace(SHARED_CONTAINER, `/workspace/${agentId}`)

    this.emitStatus()
  }

  /**
   * Unregister an agent from the shared container.
   * The shared container stays running for the app's lifetime.
   */
  unregisterAgent(agentId: string): void {
    this.activeAgentIds.delete(agentId)
    this.emitStatus()
  }

  /**
   * Stop the shared container (preserves state — fast restart next time).
   */
  async stop(): Promise<void> {
    await this.stopShared({ force: false })
  }

  /** Without `force`, the container stays running while another live runtime
   *  uses it; this runtime stops using it either way. */
  private async stopShared(opts: { force: boolean }): Promise<void> {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer)
      this.stopTimer = null
    }

    this.invalidateContainer(SHARED_CONTAINER)
    const bin = await this.findPodman()
    if (!bin) return

    // Release before reading the others: two runtimes stopping at once then
    // cannot both see the other's claim and both leave it running.
    const own = new Set(this.computeUsers.own())
    await this.computeUsers.release([SHARED_CONTAINER])
    const plan: ContainerShutdownPlan = opts.force
      ? { stop: [SHARED_CONTAINER], keep: [] }
      : planContainerShutdown([SHARED_CONTAINER], own, await this.computeUsers.others())
    if (plan.keep.length > 0) {
      console.log(`[Compute] Leaving ${SHARED_CONTAINER} running (${plan.keep[0].reason})`)
    } else {
      try {
        await this.podmanStop(bin, SHARED_CONTAINER)
      } catch { /* may already be stopped */ }
    }

    this.activeAgentIds.clear()
    this._leftRunning = plan.keep
    this.setStatus('stopped')
  }

  /**
   * Stop the running managed adf-* containers (shared + isolated) that no
   * other live runtime on this machine uses (planContainerShutdown). Called on
   * app quit and daemon shutdown. With a single runtime this is every running
   * managed container, as before the container user registry.
   */
  async stopAll(): Promise<void> {
    const bin = await this.findPodman()
    if (!bin) {
      this._leftRunning = []
      return
    }

    const pool = this.isolated.pool
    const spares = Array.from({ length: pool.size }, () => pool.take()!)
    for (const spare of spares) {
      try {
        await pool.discard(this.runner(bin), spare)
        await this.computeUsers.release([spare.name])
      } catch (err) {
        console.warn('[Compute] Spare cleanup failed', spare.name, err)
      }
    }
    const containers = await this.listContainers()
    const running = containers.filter((c) => c.running && c.managed)
    if (running.length === 0) {
      this._leftRunning = []
      await this.computeUsers.release([...this.computeUsers.own()])
      return
    }

    // Release before reading the others (see stopShared): concurrent
    // shutdowns must not each leave the shared container to the other.
    const own = new Set(this.computeUsers.own())
    await this.computeUsers.release([...own])
    const plan = planContainerShutdown(running.map((c) => c.name), own, await this.computeUsers.others())
    const kept = plan.keep.length > 0
      ? `; leaving ${plan.keep.length} running: ${plan.keep.map((k) => `${k.name} (${k.reason})`).join(', ')}`
      : ''
    console.log(`[Compute] Stopping ${plan.stop.length} container(s)${plan.stop.length ? `: ${plan.stop.join(', ')}` : ''}${kept}`)
    const stopping = running.filter((c) => plan.stop.includes(c.name))
    await Promise.all(
      stopping.map((c) => this.podmanStop(bin, c.name).catch(() => {}))
    )
    for (const c of running) {
      // A container left to another runtime is no longer this runtime's.
      this.forgetContainerRunState(c.name)
      if (stopping.includes(c)) this.setPhase(c.name, 'stopped', undefined, c.agentId)
    }
    this.activeAgentIds.clear()
    this._leftRunning = plan.keep
    this.setStatus('stopped')
  }

  async stopContainer(name: string): Promise<boolean> {
    const bin = await this.findPodman()
    if (!bin) return false
    await this.assertManagedContainer(bin, name)
    const result = await this.podmanStop(bin, name)
    if (result.code === 0) {
      this.forgetContainerRunState(name)
      this.setPhase(name, 'stopped')
      await this.computeUsers.release([name])
    }
    return result.code === 0
  }

  /**
   * At the start of a runtime: stop what a crashed one left running for an
   * agent that has another network limit now, also under the agent's old name.
   */
  async stopOutdatedLimits(): Promise<void> {
    const bin = await this.findPodman()
    const running = (await this.listContainers()).filter(c => c.running && c.managed && c.agentId)
    if (!bin || !running.length) return
    const limitOf = await this.networks.all()
    const outdated = running.filter(({ agentId = '', networkRule }) => {
      const rule = limitOf(agentId)
      return rule && readNetworkRuleKey(networkRule) !== networkRuleKey(agentId, rule)
    })
    for (const { name } of outdated) {
      const others = await this.computeUsers.others()
      // Read last: an agent can start in the meantime, and its start checks the limit itself.
      const own = this.computeUsers.own()
      if (own.has(name) || !planContainerShutdown([name], own, others).stop.length) continue
      console.log(`[Compute] Stopping ${name}: made for another network limit`)
      if ((await this.podmanStop(bin, name)).code === 0 && !this.computeUsers.own().has(name)) this.setPhase(name, 'stopped')
    }
  }

  async startContainer(name: string): Promise<boolean> {
    const bin = await this.findPodman()
    if (!bin) return false
    const labels = await this.assertManagedContainer(bin, name)
    if (name !== SHARED_CONTAINER) {
      const identity = await this.managedIdentity(bin, name, labels)
      if (identity?.kind === 'agent') await this.networks.learn(identity.agentId, readNetworkRuleKey(labels[NETWORK_RULE_LABEL]) !== 'none')
      if (identity?.kind === 'agent' && isolatedContainerName(identity.agentName, identity.agentId) === name) {
        await this.ensureIsolatedRunning(identity.agentName, identity.agentId, [], undefined, false)
        return true
      }
      if (labels[spareLabel] || isFirecracker(name) || identity?.kind === 'agent' && (this.networks.get(identity.agentId) || firecrackerName(identity.agentId))) {
        throw new Error('This environment does not match the current compute policy. Restore the original backend before starting it.')
      }
    }
    this._leftRunning = []
    await this.computeUsers.claim(name)
    const result = await this.exec0(bin, ['start', name])
    // The netns (and its firewall) is fresh after a start — reload it. No-op
    // for containers created before the feature.
    if (result.code === 0) {
      await this.applyPeerFirewall(bin, name)
      this.setPhase(name, 'ready')
      this.clearMemorySync(name)
      await this.syncMemoryLimit(name)
    }
    return result.code === 0
  }

  async destroyContainer(name: string): Promise<boolean> {
    const bin = await this.findPodman()
    if (!bin) return false
    // allowLegacy: containers created before the managed labels existed can
    // only be migrated by removal (ADF recreates a labeled one on next start),
    // so removal must not require the very label they are missing.
    let labels: Record<string, string>
    try {
      labels = await this.assertManagedContainer(bin, name, { allowLegacy: true })
    } catch (err) {
      // A failed-provision row has no container behind it: removing the row
      // is the whole action.
      if (this.record(name).failure) {
        this.record(name).removed()
        this.forgetContainerRunState(name)
        this.setPhase(name, 'absent')
        await dropCarriedDisk(this.runner(bin), name)
        return true
      }
      throw err
    }
    await this.warnRemovingUsedContainer(name)
    const result = isFirecracker(name)
      ? await removeVm(this.runner(bin), name)
      : await this.exec0(bin, ['rm', '-f', name])
    this.forgetContainerRunState(name)
    if (result.code === 0) {
      this.record(name).removed()
      await this.computeUsers.release([name])
      if (labels[spareLabel]) await removeSpareRecord(labels[spareLabel])
      this.setPhase(name, 'absent')
      if (labels[NETWORK_RULE_LABEL] && !isFirecracker(name)) await dropCarriedDisk(this.runner(bin), name)
    }
    return result.code === 0
  }

  /**
   * Delete a container and bring a fresh one up right away. Identity comes from
   * the container's labels (or the failed-provision record when the container
   * is already gone), so the recreate does not depend on the agent starting.
   * Returns `recreated: false` for legacy (unlabeled) containers — their
   * owner is unknown, so the next use recreates them.
   */
  async rebuildContainer(name: string): Promise<{ recreated: boolean }> {
    const bin = await this.requirePodman()
    const identity = await this.managedIdentity(bin, name)
    if (identity?.kind === 'agent') {
      const limited = (await this.listContainers()).some(c => c.name === name && c.restrictedNetwork)
      await this.networks.learn(identity.agentId, limited)
    }
    this.record(name).rebuilding = true
    if (identity?.kind === 'shared') {
      await this.destroy()
      await this.ensureRunning()
      return { recreated: true }
    }
    if (identity?.kind === 'agent' && isFirecracker(name) !== Boolean(firecrackerName(identity.agentId))) {
      throw new Error('Restore the original compute policy before rebuilding this environment.')
    }
    const removed = await this.destroyContainer(name)
    if (!removed) throw new Error(`Could not remove ${name}`)
    if (!identity) return { recreated: false }
    // The next request supplies the agent’s display and package settings.
    await this.ensureIsolatedRunning(identity.agentName, identity.agentId, [], undefined, false)
    return { recreated: true }
  }

  private async warnRemovingUsedContainer(name: string): Promise<void> {
    const users = await this.containerUsers(name)
    if (users.length > 0) {
      console.warn(`[Compute] Removing ${name} although ${users.join(', ')} uses it (explicit reset); it is recreated on its next use`)
    }
  }

  /** Managed identity of a container from its labels, or from the
   *  failed-provision record when the container no longer exists. */
  private async managedIdentity(
    bin: string,
    name: string,
    labels?: Record<string, string>,
  ): Promise<ProvisionFailure['identity'] | null> {
    if (!labels) {
      const { failure } = this.record(name)
      const result = await this.execStatus(bin, ['inspect', name, '--format', '{{json .Config.Labels}}'])
      if (result.code !== 0) return failure?.identity ?? null
      try { labels = objectStringValues(JSON.parse(result.stdout)) } catch { return null }
    }
    if (labels['io.adf.managed'] !== 'true') return null
    if (labels['io.adf.kind'] === 'shared') return { kind: 'shared' }
    if (labels[spareLabel]) return spareOwner(labels[spareLabel], name)
    const agentId = labels['io.adf.agent-id']
    const agentName = labels['io.adf.agent-name']
    if (!agentId || !agentName) return null
    return { kind: 'agent', agentId, agentName }
  }

  /**
   * Destroy the container completely (removes all installed packages/state).
   * Next ensureRunning() will do a full first-time setup.
   */
  async destroy(): Promise<void> {
    // An explicit reset removes the container even when another runtime uses
    // it; that runtime recreates it on its next use. containerUsers() lets
    // the confirmation warn first.
    await this.warnRemovingUsedContainer(SHARED_CONTAINER)
    await this.stopShared({ force: true })
    const bin = await this.findPodman()
    if (!bin) return

    try {
      await this.exec0(bin, ['rm', '-f', SHARED_CONTAINER])
    } catch { /* may already be removed */ }
    this.record(SHARED_CONTAINER).removed()
    console.log('[Compute] Container destroyed — will be recreated on next start')
  }

  /**
   * The compute setup wizard (Studio IPC COMPUTE_SETUP and the daemon's
   * /compute/setup both call this): check, install, machine init, machine start.
   */
  async setup(
    step: 'install' | 'machine_init' | 'machine_start' | 'check',
    installCommand?: string
  ): Promise<ComputeSetupResult> {
    if (!SETUP_STEPS.has(step)) return { success: false, error: `Unknown step: ${step}` }
    this.podmanMissAt = 0
    this._memoryController = null

    const run = async (cmd: string, cmdArgs: string[], timeout = 300_000): Promise<{ stdout: string; stderr: string; code: number; error?: string }> => {
      const cwd = await podmanCwd(cmdArgs)
      return new Promise((resolve) => {
        execFile(cmd, cmdArgs, { timeout, windowsHide: true, cwd }, (error, stdout, stderr) => {
          resolve({
            stdout: stdout?.trim() ?? '',
            stderr: stderr?.trim() ?? '',
            code: error ? 1 : 0,
            error: error
              ? (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? `\`${cmd}\` was not found`
                : error.message
              : undefined,
          })
        })
      })
    }

    if (step === 'check') {
      return { success: true, availability: await checkPodmanAvailability() }
    }

    if (step === 'install') {
      if (!installCommand) return { success: false, error: 'No install command provided' }
      // Only run a command this runtime offered. Over the daemon's HTTP API the
      // caller supplies installCommand, and execFile would otherwise run any
      // binary it names.
      const offered = (await checkPodmanAvailability()).installMethods
        .filter((m) => m.autoRunnable && m.command)
        .map((m) => m.command)
      if (!offered.includes(installCommand)) {
        return { success: false, error: 'Install command is not one this runtime can run automatically' }
      }
      // Split command string: "brew install podman", "winget install -e --id RedHat.Podman", etc.
      const [cmd, ...cmdArgs] = installCommand.split(/\s+/).filter(Boolean)

      console.log(`[Compute] Running: ${cmd} ${cmdArgs.join(' ')}`)
      const result = await run(cmd, cmdArgs)
      if (result.code !== 0) {
        return { success: false, error: result.stderr || result.error || `${cmd} failed` }
      }
      console.log('[Compute] Podman installed successfully')
      return { success: true, availability: await checkPodmanAvailability() }
    }

    const info = await checkPodmanAvailability()
    if (!info.binPath) return { success: false, error: 'Podman not installed' }
    const missingPrereq = info.prerequisites.find((p) => !p.installed)
    if (missingPrereq) {
      return { success: false, error: `Missing prerequisite: ${missingPrereq.name}. Run \`${missingPrereq.installCommand}\` first.`, availability: info }
    }

    if (step === 'machine_init') {
      // Same sizing as ensureMachine, so a wizard-created machine matches the
      // user's compute settings.
      const { memoryMb, cpus } = machineSize(this._getSettings())
      console.log(`[Compute] Initializing Podman machine (${cpus} CPUs, ${memoryMb}MB RAM)...`)
      const result = await run(info.binPath, ['machine', 'init', '--memory', String(memoryMb), '--cpus', String(cpus)], 300_000)
      // "already exists" is fine: a previous init succeeded
      if (result.code !== 0 && !/already exists/i.test(result.stderr)) {
        return { success: false, error: this.explainMachineError('init', result.stderr, result.error), availability: await checkPodmanAvailability() }
      }
      console.log('[Compute] Podman machine initialized')
      return { success: true, availability: await checkPodmanAvailability() }
    }

    if (step === 'machine_start') {
      console.log('[Compute] Starting Podman machine...')
      const result = await run(info.binPath, ['machine', 'start'], 120_000)
      if (result.code !== 0 && !/already running/i.test(result.stderr)) {
        return { success: false, error: this.explainMachineError('start', result.stderr, result.error), availability: await checkPodmanAvailability() }
      }
      console.log('[Compute] Podman machine started')
      return { success: true, availability: await checkPodmanAvailability() }
    }

    // Exhaustiveness: a new step added to the union without a branch above is
    // a compile error here rather than silently starting the machine.
    const unhandled: never = step
    return { success: false, error: `Unknown step: ${String(unhandled)}` }
  }

  // ---------------------------------------------------------------------------
  // Exec helpers (used by PodmanStdioTransport and fs_transfer)
  // ---------------------------------------------------------------------------

  /**
   * Spawn an interactive exec inside the container (for MCP stdio transport).
   * Returns the raw ChildProcess so the caller can pipe stdin/stdout.
   */
  spawnExec(agentId: string, command: string, args: string[], env?: Record<string, string>, cwd?: string): ChildProcess {
    if (!this.podmanBin) throw new Error('Podman not initialized')

    const execArgs: string[] = ['exec', '-i', '-w', cwd ?? `/workspace/${agentId}`]

    if (env) {
      for (const [k, v] of Object.entries(env)) {
        execArgs.push('-e', `${k}=${v}`)
      }
    }

    execArgs.push(SHARED_CONTAINER, command, ...args)

    return spawn(this.podmanBin, execArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
  }

  /**
   * Spawn an ephemeral image-backed process. The container is removed when the
   * process exits, so the binding owns the container lifecycle.
   */
  async spawnImageProcess(image: string, command: string, args: string[], env?: Record<string, string>, cwd?: string): Promise<ChildProcess> {
    const bin = await this.requirePodman()
    await this.ensureMachine(bin)

    const imageCheck = await this.exec0(bin, ['image', 'exists', image])
    if (imageCheck.code !== 0) {
      await this.exec0(bin, ['pull', image], 120_000)
    }

    const memoryArgs = await this.hasMemoryController(bin) ? containerMemoryArgs(this._getSettings()) : []
    const runArgs: string[] = ['run', '--rm', '-i', '--init', '--network=bridge', ...memoryArgs]
    if (cwd) runArgs.push('-w', cwd)
    if (env) {
      for (const [k, v] of Object.entries(env)) {
        runArgs.push('-e', `${k}=${v}`)
      }
    }
    runArgs.push(image, command, ...args)

    return spawn(bin, runArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
  }

  /**
   * Copy a file from the host into a container.
   * Creates parent directories automatically. Rejects when the copy fails.
   */
  async copyToContainer(hostPath: string, containerPath: string, containerName = SHARED_CONTAINER, signal?: AbortSignal): Promise<void> {
    const bin = await this.requirePodman()

    if (isFirecracker(containerName)) return vmCopy(this.runner(bin), containerName, hostPath, containerPath, true, signal)
    // Ensure parent directory exists inside container. A failure alone is no
    // error: exec refuses a stopped container, where cp still works.
    const parentDir = containerPath.substring(0, containerPath.lastIndexOf('/'))
    const mkdir = parentDir ? await this.exec0(bin, ['exec', containerName, 'mkdir', '-p', parentDir], undefined, signal) : null

    await this.cp(bin, [hostPath, `${containerName}:${containerPath}`], hostPath, { earlierError: mkdir?.code ? mkdir.stderr : '', signal })
  }

  /** `podman cp` that rejects on failure; exec0 itself never does. The error reaches agents, so it leaves out the host path. */
  private async cp(bin: string, paths: [source: string, dest: string], hostPath: string, { earlierError = '', signal }: { earlierError?: string; signal?: AbortSignal }): Promise<void> {
    const result = await this.exec0(bin, ['cp', ...paths], COPY_TIMEOUT_MS, signal)
    if (result.code === 0) return
    const reason = signal?.aborted ? INTERRUPTED : result.timedOut
      ? `timed out after ${COPY_TIMEOUT_MS / 1000} s; part of it may have been copied`
      : [result.stderr, earlierError].filter(Boolean).join(' ')
          .replaceAll(hostPath.replaceAll('\\', '\\\\'), '<local copy>').replaceAll(hostPath, '<local copy>')
          .slice(-600) || `podman exited with code ${result.code}`
    throw new Error(`Copy to or from the container failed: ${reason}`)
  }

  /** Whether a regular file exists inside a container (exec `test -f`). */
  async containerFileExists(containerName: string, containerPath: string): Promise<boolean> {
    const bin = await this.requirePodman()
    const result = await this.exec0(bin, containerExec(containerName, ['test', '-f', containerPath]))
    return result.code === 0
  }

  /** Byte size of a regular file inside a container, or null when absent / not a file. */
  async containerFileSize(containerName: string, containerPath: string): Promise<number | null> {
    const bin = await this.requirePodman()
    const result = await this.exec0(bin, containerExec(containerName, ['sh', '-c', 'test -f "$1" && wc -c < "$1"', 'sh', containerPath]))
    if (result.code !== 0) return null
    const size = Number.parseInt(result.stdout, 10)
    return Number.isFinite(size) ? size : null
  }

  /** Read a file's bytes out of a container by absolute container path (via `podman cp`). */
  async readContainerFile(containerName: string, containerPath: string): Promise<Buffer> {
    const tmpDir = mkdtempSync(join(tmpdir(), 'adf-linked-'))
    const tmpPath = join(tmpDir, 'data')
    try {
      await this.copyFromContainer(containerPath, tmpPath, containerName)
      return readFileSync(tmpPath)
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  /**
   * Copy a file from a container to the host. Rejects when the copy fails.
   */
  async copyFromContainer(containerPath: string, hostPath: string, containerName = SHARED_CONTAINER, signal?: AbortSignal): Promise<void> {
    const bin = await this.requirePodman()
    if (isFirecracker(containerName)) return vmCopy(this.runner(bin), containerName, hostPath, containerPath, false, signal)
    await this.cp(bin, [`${containerName}:${containerPath}`, hostPath], hostPath, { signal })
  }

  // ---------------------------------------------------------------------------
  // Container create/start (shared by ensureRunning and ensureIsolatedRunning)
  // ---------------------------------------------------------------------------

  /**
   * Ensure a container with the given name exists and is running.
   * If it exists stopped, start it (fast). If it doesn't exist, create and provision.
   */
  private async ensureContainerRunning(
    bin: string,
    containerName: string,
    identity: ProvisionFailure['identity'],
    vm = false,
  ): Promise<void> {
    const spare = containerName.startsWith(sparePrefix)
    const labels = ['--label', 'io.adf.managed=true', '--label', `io.adf.kind=${identity.kind}`]
    const owner = identity.kind === 'agent' && !spare ? identity : undefined
    const rule = owner && this.networks.get(owner.agentId)
    const ruleKey = networkRuleKey(owner?.agentId ?? '', rule)
    const usedElsewhere = async () => {
      const others = await this.computeUsers.others()
      return others.unreadable.length > 0 || others.claims.has(containerName)
    }
    if (spare) labels.push('--label', `${spareLabel}=${containerName}`)
    else if (identity.kind === 'agent') labels.push('--label', `io.adf.agent-id=${identity.agentId}`, '--label', `io.adf.agent-name=${identity.agentName}`)
    if (vm) {
      const settings = this._getSettings()
      const retired = await ensureVm(this.runner(bin), containerName, {
        labels,
        memory: containerMemoryArgs(settings),
        limitMb: containerMemoryLimitMb(settings.containerMemoryMb),
        network: vmNetwork(rule),
        rule: ruleKey,
        shared: usedElsewhere,
        onBoot: detail => {
          this.clearRunCaches(containerName)
          this.setPhase(containerName, 'provisioning', detail, identity.kind === 'agent' ? identity.agentId : undefined)
        },
      })
      if (retired) await removeSpareRecord(retired)
      this.setPhase(containerName, 'ready', undefined, identity.kind === 'agent' ? identity.agentId : undefined)
      return
    }
    const compatibility = await this.getBrowserRuntimeCompatibility(bin)
    const record = this.record(containerName)

    // Check if container already exists. On timeout (VM wake latency) retry
    // once with a long timeout — falling through to create on a timed-out
    // inspect would fail with "name already in use".
    const agentId = identity.kind === 'agent' ? identity.agentId : undefined
    const state = ['--format', `{{.State.Running}}|{{index .Config.Labels "${NETWORK_RULE_LABEL}"}}|{{index .Config.Labels "${spareLabel}"}}`]
    const inspectResult = await this.execStatus(bin, ['container', 'inspect', containerName, ...state])
    const [running, madeFor, wasSpare] = inspectResult.stdout.trim().split('|')
    if (inspectResult.code === 0 && owner && readNetworkRuleKey(madeFor) !== ruleKey) {
      // Made for another limit: it never starts again. Its disk goes on.
      if (await usedElsewhere()) throw new Error('Another ADF runtime uses this workspace. Stop it there before changing its network limit.')
      this.setPhase(containerName, 'provisioning', 'Applying the new network limit', agentId)
      await carryDisk(this.runner(bin), containerName)
      if (wasSpare && wasSpare !== '<no value>') await removeSpareRecord(wasSpare)
      record.removed()
    } else if (inspectResult.code === 0) {
      if (running === 'true') {
        await this.ensureBrowserCompatibility(bin, containerName, compatibility)
        this.setPhase(containerName, 'ready', undefined, agentId)
        return // Already running
      } else {
        // Exists but stopped — fast restart
        console.log(`[Compute] Starting existing container ${containerName}...`)
        this.setPhase(containerName, 'starting', 'Starting container', agentId)
        const startResult = await this.exec0(bin, ['start', containerName], 30_000)
        if (startResult.code !== 0) {
          this.setPhase(containerName, 'stopped', undefined, agentId)
          throw new Error(startResult.stderr || `Failed to start ${containerName}`)
        }
        // Not invalidateContainer: the shared ensureRunning memo stays intact
        // because this very call is what backs it.
        record.endRun()
        this.clearMemorySync(containerName)
        await this.ensureBrowserCompatibility(bin, containerName, compatibility)
        this.setPhase(containerName, 'ready', undefined, agentId)
        return
      }
    }

    // First-time setup: create + provision
    console.log(`[Compute] Creating container ${containerName}...`)
    record.endRun()
    this.clearMemorySync(containerName)
    {
      const cfg = this._getSettings()
      const image = cfg.containerImage || DEFAULT_SETTINGS.containerImage
      const failProvision = async (message: string): Promise<never> => {
        await this.exec0(bin, ['rm', '-f', containerName]).catch(() => ({ stdout: '', stderr: '', code: 1 }))
        console.error(`[Compute] ${message}`)
        record.removed()
        record.failure = { message, at: Date.now(), image, identity }
        this.setPhase(containerName, 'failed', message, agentId)
        throw new Error(message)
      }
      this.setPhase(containerName, 'provisioning', 'Creating container', agentId)

      // apt-get and TLS both trust the VM clock; fix it before they run.
      await this.syncMachineClock(bin, { force: true })

      const imageCheck = await this.exec0(bin, ['image', 'exists', image])
      if (imageCheck.code !== 0) {
        console.log(`[Compute] Pulling image ${image}...`)
        const pullResult = await this.exec0(bin, ['pull', image], 120_000)
        if (pullResult.code !== 0) throw new Error(pullResult.stderr || `Failed to pull ${image}`)
      }

      const pkgs = cfg.containerPackages?.length ? cfg.containerPackages : DEFAULT_SETTINGS.containerPackages
      // SME hosts need the compiler before the guest loses internet access.
      const alpine = image.includes('alpine')
      const carried = owner && await carriedDisk(this.runner(bin), containerName)
      const recipe = environmentRecipe(image, [
        ...pkgs,
        ...(rule && compatibility.maskSme ? ['gcc', alpine ? 'musl-dev' : 'libc6-dev'] : []),
        ...(rule?.mode === 'allowlist' ? ['ca-certificates'] : []),
      ])
      this.setPhase(containerName, 'provisioning', 'Preparing the local environment image', agentId)
      const prepared = carried ?? await this.images.prepare((args, timeout) => this.exec0(bin, args, timeout), image, recipe, record.rebuilding)
        .catch(err => {
          if (rule) throw new Error('Cannot prepare the workspace image. ' + (err instanceof Error ? err.message : String(err)))
          // Older or restricted Podman installations may not support local builds.
          console.warn('[Compute] Preparing packages inside the container instead:', err instanceof Error ? err.message : err)
        })

      const chromiumPath = compatibility.maskSme ? CHROMIUM_WRAPPER : '/usr/bin/chromium'
      const browserIdentity = this.getBrowserHostIdentity()
      // --init: PID 1 is otherwise `sleep infinity`, which never reaps — every
      // dead exec-session child would linger as a zombie. Podman injects a
      // reaping init that runs the command below as its child.
      const memoryArgs = await this.hasMemoryController(bin) ? containerMemoryArgs(cfg) : []
      if (rule && !prepared) throw new Error('An agent with a network limit needs an image prepared in advance. Check the Podman build and retry.')
      const runArgs = ['run', '-d', '--init', '--name', containerName, ...memoryArgs, ...labels,
        ...(rule || carried ? ['--label', `${NETWORK_RULE_LABEL}=${ruleKey}`] : []),
        // A carried disk brings the labels of its old container.
        ...(carried ? ['--label', `${spareLabel}=`] : []),
        ...podmanNetworkArgs(rule, [
          // Only agents without a limit share an npm cache and load the peer firewall.
          '-v', `${NPM_CACHE_VOLUME}:${NPM_CACHE_MOUNT}`,
          '-e', `npm_config_cache=${NPM_CACHE_MOUNT}`,
          '--cap-add', 'NET_ADMIN',
          '--label', `${PEER_ISOLATION_LABEL}=${PEER_ISOLATION_VERSION}`,
        ]),
        '--label', `io.adf.schema=${RUNTIME_SCHEMA}`,
        '--label', `${RUNTIME_SCHEMA_LABEL}=${RUNTIME_SCHEMA}`,
        '--label', `${RUNTIME_PLATFORM_LABEL}=native`,
        '--label', `${RUNTIME_BROWSER_COMPAT_LABEL}=${compatibility.maskSme ? 'mask-sme' : 'none'}`,
        // Puppeteer: use system Chromium, skip download, run without sandbox in container
        // Browser automation: use system Chromium + ChromeDriver, no sandbox in container
        '-e', 'PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true',
        '-e', `PUPPETEER_EXECUTABLE_PATH=${chromiumPath}`,
        '-e', 'PUPPETEER_ARGS=--no-sandbox --disable-setuid-sandbox',
        '-e', `CHROME_BIN=${chromiumPath}`,
        '-e', 'CHROMEDRIVER_PATH=/usr/bin/chromedriver',
        '-e', 'CHROMIUM_FLAGS=--no-sandbox --disable-dev-shm-usage',
        // Selenium/webdriver-manager: use system chromedriver, don't download
        '-e', 'WDM_LOCAL=1',
        '-e', 'SE_CHROMEDRIVER=/usr/bin/chromedriver',
        '-e', `TZ=${browserIdentity.timezone}`,
        '-e', 'LANG=C.UTF-8',
        '-e', 'LC_ALL=C.UTF-8',
        '-e', `ADF_BROWSER_LOCALE=${browserIdentity.locale}`,
      ]
      if (identity.kind === 'agent') {
        // Visible browser: publish noVNC to host loopback (ports are fixed at
        // create time) and give every process a display to render on. Any
        // automation stack (MCP server, compute_exec script) inherits DISPLAY.
        if (!rule) {
          const hostPort = await this.allocateNovncPort(record)
          runArgs.push('-p', `127.0.0.1:${hostPort}:${NOVNC_CONTAINER_PORT}`)
          runArgs.push('--label', `${NOVNC_PORT_LABEL}=${hostPort}`)
        }
        runArgs.push('-e', 'DISPLAY=:99')
        // Legacy Puppeteer compatibility. The managed browser is owned by ADF;
        // maintained browser MCP servers should attach to its CDP endpoint.
        runArgs.push('-e', 'PUPPETEER_LAUNCH_OPTIONS={"headless":false,"defaultViewport":null,"args":["--no-sandbox","--test-type","--disable-dev-shm-usage","--start-maximized"]}')
        runArgs.push('-e', `PLAYWRIGHT_MCP_CDP_ENDPOINT=http://127.0.0.1:${BROWSER_CDP_PORT}`)
        runArgs.push('-e', 'ALLOW_DANGEROUS=true')
      }
      runArgs.push(prepared || image, 'sh', '-c', 'mkdir -p /workspace && exec sleep infinity')
      let createResult: Awaited<ReturnType<typeof this.exec0>> | undefined
      try {
        createResult = await this.exec0(bin, runArgs)
      } finally {
        // Release the port: a container that exists after all has its own, read from its label.
        if (createResult?.code !== 0) record.novncPort = undefined
      }
      if (createResult.code !== 0) {
        record.phase = undefined
        if (/already in use/i.test(createResult.stderr)) {
          // The container exists after all — a concurrent creator won the race,
          // or a timed-out inspect hid it. Re-inspect with a long timeout and
          // use the existing container instead of failing the bring-up.
          const recheck = await this.exec0(bin, ['container', 'inspect', containerName, ...state], LONG_STATUS_TIMEOUT_MS)
          const [up, made] = recheck.stdout.trim().split('|')
          if (recheck.code === 0 && readNetworkRuleKey(made) === ruleKey) {
            if (up !== 'true') {
              const restart = await this.exec0(bin, ['start', containerName], 30_000)
              if (restart.code !== 0) throw new Error(restart.stderr || `Failed to start ${containerName}`)
              record.endRun()
            }
            console.log(`[Compute] Container ${containerName} already existed — reusing it`)
            await this.ensureBrowserCompatibility(bin, containerName, compatibility)
            this.setPhase(containerName, 'ready', undefined, agentId)
            return
          }
        }
        throw new Error(createResult.stderr || `Failed to create ${containerName}`)
      }

      if (!prepared) {
        this.setPhase(containerName, 'provisioning', 'Installing packages (a minute or two)', agentId)
        const result = await this.exec0(bin, ['exec', containerName, ...recipe.install], 600_000)
        if (result.code !== 0) await failProvision(`Package installation failed in ${containerName}: ${describeAptFailure(result)}`)
        this.setPhase(containerName, 'provisioning', 'Installing uv', agentId)
        const uv = await this.exec0(bin, ['exec', containerName, ...recipe.uv], 120_000)
        if (uv.code !== 0) await failProvision(`uv installation failed in ${containerName}: ${uv.stderr.slice(-500)}`)
      }

      record.failure = undefined
      record.rebuilding = false
      console.log(`[Compute] Container ${containerName} provisioned successfully`)
      await this.ensureBrowserCompatibility(bin, containerName, compatibility)
      this.setPhase(containerName, 'ready', undefined, agentId)
    }
  }

  /** Whether Podman can apply a memory limit; null when it could not say. A definite answer is
   *  kept; after null Podman is asked again next time. exec0 rejects when spawn throws instead of
   *  reporting (E2BIG, ENOMEM). */
  private async hasMemoryController(bin: string): Promise<boolean | null> {
    if (this._memoryController !== null) return this._memoryController
    const info = await this.exec0(bin, ['info', '--format', '{{.Host.CgroupControllers}}'], 15_000).catch(() => null)
    if (info?.code !== 0) {
      console.warn('[Compute] Could not read podman info; applying no container memory cap for now')
      return null
    }
    this._memoryController = /\bmemory\b/.test(info.stdout)
    if (!this._memoryController) console.warn('[Compute] The cgroup memory controller is not available to Podman; containers run without a memory cap')
    return this._memoryController
  }

  /** Update a running container's limit, as Podman before 5.1 can only update a
   *  live one. Never fatal. Returns whether the container is in line; without a
   *  memory controller there is nothing to bring in line. */
  private async applyContainerMemoryLimit(containerName: string, setting: unknown): Promise<boolean> {
    try {
      const bin = await this.requirePodman()
      const current = await this.execStatus(bin, ['container', 'inspect', containerName, '--format', '{{.HostConfig.Memory}}'])
      const text = current.stdout.trim()
      if (current.code !== 0 || !/^\d+$/.test(text)) throw new Error(current.stderr.trim().slice(0, 200) || 'its current limit is unreadable')
      const args = containerMemoryUpdateArgs(Number(text), { containerMemoryMb: setting })
      if (!args) return true
      const controller = await this.hasMemoryController(bin)
      if (controller !== true) return controller === false
      if (this._shuttingDown) return false
      const result = await this.exec0(bin, ['update', ...args, containerName])
      if (result.code !== 0) throw new Error((result.stderr || result.stdout).slice(0, 200))
      return true
    } catch (err) {
      console.warn(`[Compute] Could not update the memory limit of ${containerName}:`, err instanceof Error ? err.message : err)
      return false
    }
  }

  /** The one rule for every container in use: in line is a lookup; otherwise
   *  apply once, shared by overlapping callers and after any earlier apply. A
   *  failure is retried after PODMAN_MISS_TTL_MS, or at once if the setting changes. */
  private syncMemoryLimit(name: string): Promise<void> {
    const setting = this._getSettings().containerMemoryMb
    const container = this.record(name)
    const known = container.memorySync
    if (known && known.setting === setting && !(known.failedAt !== undefined && performance.now() - known.failedAt >= PODMAN_MISS_TTL_MS)) return known.done
    const record = { setting, done: Promise.resolve(), failedAt: undefined as number | undefined }
    record.done = (known?.done ?? Promise.resolve()).then(() => this.applyContainerMemoryLimit(name, setting)).then((inLine) => {
      if (!inLine) record.failedAt = performance.now()
    })
    container.memorySync = record
    return record.done
  }

  /** A new run: check the limit again, after any apply still running. A dead-container
   *  signal (`keepFailed`) leaves a failed apply to wait out its interval. */
  private clearMemorySync(name: string, keepFailed = false): void {
    const record = this.record(name)
    const known = record.memorySync
    if (known && !(keepFailed && known.failedAt !== undefined)) record.memorySync = { done: known.done }
  }

  /** Load the peer-isolation firewall in a container that was created with it
   *  (labelled + NET_ADMIN). Runs on every bring-up because the netns — and its
   *  nftables — is fresh after each container start. A no-op for older
   *  containers (label absent), which the UI surfaces as `outdated`. Best
   *  effort: a failure is logged, never fatal to the container bring-up. */
  private async applyPeerFirewall(bin: string, containerName: string): Promise<void> {
    const labelled = await this.exec0(bin, [
      'inspect', containerName, '--format', `{{index .Config.Labels "${PEER_ISOLATION_LABEL}"}}`,
    ], QUICK_EXEC_TIMEOUT_MS)
    if (labelled.code !== 0 || labelled.stdout.trim() !== PEER_ISOLATION_VERSION) return
    const res = await this.exec0(bin, ['exec', containerName, 'sh', '-c', PEER_FIREWALL_SCRIPT], 15_000)
    if (res.code !== 0) {
      console.warn(`[Compute] Peer firewall not applied in ${containerName}: ${(res.stderr || res.stdout).slice(0, 200)}`)
    }
  }

  /** Select the process-local compatibility needed by the browser runtime. */
  private getBrowserRuntimeCompatibility(bin: string): Promise<BrowserRuntimeCompatibility> {
    if (this._browserCompatibilitySelection) return this._browserCompatibilitySelection
    this._browserCompatibilitySelection = (async () => {
      const info = await this.exec0(bin, ['info', '--format', '{{.Host.Arch}}'], 15_000)
      if (info.code !== 0) return {}

      let features: string[] | undefined
      if (process.platform === 'darwin' && /^(arm64|aarch64)$/i.test(info.stdout.trim())) {
        const result = await this.exec0(bin, [
          'machine', 'ssh',
          "sed -n 's/^Features[[:space:]]*:[[:space:]]*//p' /proc/cpuinfo | head -1",
        ], 15_000)
        if (result.code === 0 && result.stdout.trim()) features = result.stdout.trim().split(/\s+/)
      }

      const selection = selectBrowserRuntimeCompatibility(process.platform, info.stdout, features)
      if (selection.maskSme) {
        console.warn(`[Compute] Enabling native Chromium SME compatibility mask (${selection.reason})`)
      }
      return selection
    })()
    return this._browserCompatibilitySelection
  }

  /** Install a tiny process-local HWCAP shim and Chromium wrapper. This masks
   *  SME only for Chromium and its children; the VM kernel and every other
   *  process retain their real CPU capabilities. */
  private async ensureBrowserCompatibility(
    bin: string,
    containerName: string,
    compatibility: BrowserRuntimeCompatibility,
  ): Promise<void> {
    const record = this.record(containerName)
    if (!compatibility.maskSme || record.shimInstalled) return

    const chromium = await this.exec0(bin, ['exec', containerName, 'sh', '-c', 'command -v /usr/bin/chromium >/dev/null 2>&1'])
    if (chromium.code !== 0) return

    const existing = await this.exec0(bin, [
      'exec', containerName, 'sh', '-c',
      `test -r ${SME_MASK_LIBRARY} && test -x ${CHROMIUM_WRAPPER}`,
    ])
    if (existing.code === 0) {
      record.shimInstalled = true
      return
    }

    console.log(`[Compute] Installing native Chromium compatibility shim in ${containerName}...`)
    const compiler = await this.exec0(bin, [
      'exec', containerName, 'sh', '-c',
      'command -v gcc >/dev/null 2>&1 || { if command -v apt-get >/dev/null 2>&1; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends gcc libc6-dev; elif command -v apk >/dev/null 2>&1; then apk add --no-cache gcc musl-dev; else echo "No supported package manager for Chromium compatibility compiler" >&2; exit 1; fi; }',
    ], 300_000)
    if (compiler.code !== 0) {
      throw new Error(`Failed to prepare Chromium compatibility shim in ${containerName}: ${compiler.stderr.slice(0, 500)}`)
    }

    const tempRoot = mkdtempSync(join(tmpdir(), 'adf-chromium-compat-'))
    const sourcePath = join(tempRoot, 'adf-no-sme.c')
    const wrapperPath = join(tempRoot, 'chromium')
    writeFileSync(sourcePath, SME_MASK_SOURCE, { mode: 0o600 })
    writeFileSync(wrapperPath, CHROMIUM_WRAPPER_SOURCE, { mode: 0o700 })
    try {
      const sourceCopy = await this.exec0(bin, ['cp', sourcePath, `${containerName}:/tmp/adf-no-sme.c`], 30_000)
      const wrapperCopy = await this.exec0(bin, ['cp', wrapperPath, `${containerName}:/tmp/adf-chromium-wrapper`], 30_000)
      if (sourceCopy.code !== 0 || wrapperCopy.code !== 0) {
        throw new Error(sourceCopy.stderr || wrapperCopy.stderr || 'failed to stage compatibility sources')
      }
      const build = await this.exec0(bin, [
        'exec', containerName, 'sh', '-c',
        `mkdir -p /usr/local/lib/adf && gcc -shared -fPIC -O2 -Wall -Wextra -o ${SME_MASK_LIBRARY} /tmp/adf-no-sme.c -ldl && install -m 755 /tmp/adf-chromium-wrapper ${CHROMIUM_WRAPPER} && rm -f /tmp/adf-no-sme.c /tmp/adf-chromium-wrapper`,
      ], 60_000)
      if (build.code !== 0) {
        throw new Error(build.stderr || 'compatibility shim compilation failed')
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
    record.shimInstalled = true
  }

  /** Start a real renderer before advertising the browser session to the UI. */
  private async verifyBrowserRuntime(bin: string, containerName: string): Promise<void> {
    const { run } = this.record(containerName)
    if (run.browserVerified) return
    await this.exec0(bin, containerExec(containerName, ['mkdir', '-p', '/tmp/adf-browser']), 15_000)
    const renderer = await this.exec0(bin, containerExec(containerName, ['sh', '-c', BROWSER_RENDERER_PROBE]), 35_000)
    if (renderer.code !== 0) {
      const log = await this.exec0(bin, containerExec(containerName, ['sh', '-c', 'tail -n 40 /tmp/adf-browser/probe.log 2>/dev/null']), 15_000)
      const detail = log.stdout.trim() || renderer.stderr.trim() || 'renderer exited without diagnostics'
      throw new Error(`Chromium renderer health check failed in ${containerName}: ${detail.slice(0, 1000)}`)
    }
    run.browserVerified = true
  }

  // ---------------------------------------------------------------------------
  // Visible desktop + browser (Xtigervnc + Openbox/tint2 + noVNC inside agent containers)
  // ---------------------------------------------------------------------------

  /**
   * Allocate a free host loopback port for a new container's noVNC publish.
   * Skips ports reserved by any managed container's label (including stopped
   * containers, whose ports rebind on start) before probing bind-freeness.
   * Claims the port on `record` with no await between the check and the claim.
   */
  private async allocateNovncPort(record: ContainerRecord): Promise<number> {
    const reserved = new Set<number>()
    for (const { novncPort } of this._records.values()) {
      if (novncPort != null) reserved.add(novncPort)
    }
    const bin = await this.findPodman()
    if (bin) {
      const result = await this.exec0(bin, [
        'ps', '-a', '--filter', 'label=io.adf.managed=true',
        '--format', `{{ index .Labels "${NOVNC_PORT_LABEL}" }}`, '--noheading'
      ], QUICK_EXEC_TIMEOUT_MS)
      if (result.code === 0) {
        for (const line of result.stdout.split('\n')) {
          const port = parseInt(line.trim(), 10)
          if (Number.isFinite(port)) reserved.add(port)
        }
      }
    }
    for (let p = NOVNC_PORT_BASE; p < NOVNC_PORT_BASE + 200; p++) {
      if (reserved.has(p)) continue
      if (await isHostPortFree(p, '127.0.0.1') && ![...this._records.values()].some((r) => r.novncPort === p)) {
        record.novncPort = p
        return p
      }
    }
    throw new Error('No free port available for the container browser display')
  }

  /**
   * Host port published to the container's noVNC server, or null for
   * containers created before browser support. Survives app restarts via the
   * container label.
   */
  async getNovncHostPort(containerName: string): Promise<number | null> {
    const record = this.record(containerName)
    if (isFirecracker(containerName) || record.network) return record.run.desktopTunnel?.port ?? null
    if (record.novncPort !== undefined) return record.novncPort
    const bin = await this.findPodman()
    if (!bin) return null
    const result = await this.exec0(bin, [
      'container', 'inspect', containerName,
      '--format', `{{ index .Config.Labels "${NOVNC_PORT_LABEL}" }}`
    ], QUICK_EXEC_TIMEOUT_MS)
    const port = result.code === 0 ? parseInt(result.stdout.trim(), 10) : NaN
    // A create may have claimed a port meanwhile (TypeScript still sees undefined here).
    const claimed = record.novncPort as number | null | undefined
    if (claimed !== undefined) return claimed
    return record.novncPort = Number.isFinite(port) ? port : null
  }

  /** Start the display stack once per container run and resolve only after
   *  noVNC is accepting HTTP requests. All concurrent callers share this
   *  readiness promise, so MCP and the viewer cannot race display startup. */
  private ensureBrowserStack(containerName: string): Promise<void> {
    const { run, network } = this.record(containerName)
    if (run.stackStarted) return Promise.resolve()
    if (run.stackStarting) return run.stackStarting

    const tunnelled = isFirecracker(containerName) || !!network
    const start = async () => {
      let hostPort = tunnelled ? null : await this.getNovncHostPort(containerName)
      if (!tunnelled && hostPort === null) throw new Error('container has no published noVNC port')
      const bin = await this.requirePodman()
      // Self-heal may install the whole desktop on an older container — same budget as provisioning.
      const prep = await this.exec0(bin, containerExec(containerName, ['sh', '-c', BROWSER_STACK_PREP]), 600_000)
      if (prep.code !== 0) throw new Error(prep.stderr.slice(0, 300) || 'display stack prep failed')
      const configUpdated = prep.stdout.includes(DESKTOP_CONFIG_UPDATED_MARK)
      if (configUpdated) {
        // Daemons outlive Studio restarts and read config only at start:
        // restart the panel and desktop (the loop below brings them back),
        // reconfigure the WM in place after the loop.
        await this.exec0(bin, containerExec(containerName, ['sh', '-c', 'pkill -x tint2; pkill -x pcmanfm; sleep 0.5; true']), 15_000)
      }
      for (const daemon of BROWSER_STACK_DAEMONS) {
        const check = await this.exec0(bin, containerExec(containerName, ['sh', '-c', aliveCheck(daemon.proc)]), 15_000)
        if (check.stdout.trim() !== 'yes') {
          const started = await this.exec0(bin, containerExec(containerName, ['sh', '-c', daemon.command], { detached: true }), 15_000)
          if (started.code !== 0) throw new Error(`${daemon.proc}: ${started.stderr.slice(0, 200)}`)
        }
        if (daemon.waitAfter) {
          const waited = await this.exec0(bin, containerExec(containerName, ['sh', '-c', daemon.waitAfter]), 15_000)
          if (waited.code !== 0) throw new Error(`${daemon.proc} did not come up; see /tmp/adf-browser/*.log`)
        }
      }
      if (configUpdated) {
        await this.exec0(bin, containerExec(containerName, ['sh', '-c', `${DESKTOP_ENV}; openbox --reconfigure`]), 15_000)
      }
      const ready = await this.exec0(bin, containerExec(containerName, ['sh', '-c', BROWSER_STACK_READY]), 30_000)
      if (ready.code !== 0) throw new Error(ready.stderr.slice(0, 300) || 'noVNC readiness check failed')
      if (tunnelled) {
        const tunnel = startLoopbackTunnel({ podmanBin: bin, containerName, hostPort: 0, containerPort: NOVNC_CONTAINER_PORT })
        await tunnel.ready
        if (this._shuttingDown || this.record(containerName).run !== run) {
          tunnel.close()
          throw new Error('VM desktop stopped')
        }
        run.desktopTunnel = tunnel
        hostPort = tunnel.port
      }
      // The desktop is up: a browser that fails to open must not fail the
      // stack (and re-run prep on every later call) — it is retried on demand.
      run.stackStarted = true
      console.log(`[Compute] Desktop ready in ${containerName} (noVNC on 127.0.0.1:${hostPort})`)
      await this.ensureManagedBrowser(bin, containerName)
    }
    const tracked: Promise<void> = start().catch((err) => {
      // The container stopped meanwhile, which already closed the tunnel.
      if (this.record(containerName).run !== run) throw err
      run.desktopTunnel?.close()
      run.desktopTunnel = undefined
      console.warn(`[Compute] Browser display stack failed in ${containerName}:`, err instanceof Error ? err.message : err)
      run.stackStarted = false
      throw err
    }).finally(() => { run.stackStarting = undefined })
    run.stackStarting = tracked
    this.trackStart(tracked)
    return tracked
  }

  /** Install the managed-browser control script and open the browser as part
   *  of desktop boot. ADF owns one Chromium, independently of any MCP server:
   *  MCP processes may restart and reconnect over CDP without closing the
   *  user's tabs, cookies, or authenticated session. After boot the browser is
   *  on demand — see ensureManagedBrowserUp and the script itself. A browser
   *  that fails to open (or is held down) does not fail the desktop: the
   *  reason is logged and resurfaces when a consumer asks for the browser. */
  private async ensureManagedBrowser(bin: string, containerName: string): Promise<void> {
    const identity = this.getBrowserHostIdentity()
    const compatibility = isFirecracker(containerName) ? null : await this.getBrowserRuntimeCompatibility(bin)
    const chromium = compatibility?.maskSme ? CHROMIUM_WRAPPER : '/usr/bin/chromium'
    const script = browserControlScript(chromium, identity, containerName)
    // Atomic replace: a launcher or agent may be executing the old script.
    const installed = await this.exec0(bin, containerExec(containerName, ['sh', '-c',
      `${shellWriteFile(`${BROWSER_CONTROL_SCRIPT}.tmp`, script)} && chmod 755 '${BROWSER_CONTROL_SCRIPT}.tmp' && mv -f '${BROWSER_CONTROL_SCRIPT}.tmp' '${BROWSER_CONTROL_SCRIPT}'`,
    ]), 15_000)
    if (installed.code !== 0) throw new Error(`adf-browser install: ${installed.stderr.slice(0, 300)}`)

    const started = await this.exec0(bin, containerExec(containerName, ['sh', '-c', `'${BROWSER_CONTROL_SCRIPT}' start`]), browserStartTimeout(containerName))
    if (started.code === BROWSER_HELD_EXIT_CODE) {
      console.log(`[Compute] Managed browser in ${containerName} is held down (adf-browser stop); leaving it closed`)
    } else if (started.code !== 0) {
      console.warn(`[Compute] Managed browser did not open in ${containerName}:`, started.stderr.slice(0, 300))
    }
  }

  /**
   * Open the managed browser for a consumer about to attach over CDP (a
   * browser MCP server being spawned). Ordinary containers start the
   * desktop in the background. Firecracker waits for the guest to finish
   * launching Chromium. Once the desktop runs, a closed browser is
   * opened again (a few seconds). Throws with the reason when it cannot be
   * opened, including when `adf-browser stop` holds it down — the spawn then
   * fails with that message instead of an opaque CDP connection error.
   */
  async ensureManagedBrowserUp(containerName: string): Promise<void> {
    if (containerName === SHARED_CONTAINER || this._shuttingDown) return
    if (isFirecracker(containerName)) await this.browserReady(containerName)
    if (!this.record(containerName).run.stackStarted) {
      this.kickBrowserReady(containerName)
      return
    }
    const bin = await this.requirePodman()
    const result = await this.exec0(bin, containerExec(containerName, ['sh', '-c', `'${BROWSER_CONTROL_SCRIPT}' start`]), browserStartTimeout(containerName))
    if (result.code !== 0) {
      const reason = result.stderr.trim().slice(0, 300) || 'managed Chromium did not come up'
      console.warn(`[Compute] Managed browser in ${containerName}: ${reason}`)
      throw new Error(reason)
    }
  }

  private getBrowserHostIdentity(): BrowserHostIdentity {
    const resolved = Intl.DateTimeFormat().resolvedOptions()
    return normalizeBrowserHostIdentity(resolved.timeZone, resolved.locale)
  }

  /**
   * Watch a running agent container for browser processes (any source: MCP
   * server, compute_exec script, raw chromium). On the first appearance emit
   * 'browser-session' so the UI can open a viewer tab; re-arms after the
   * browser exits so a later relaunch re-emits.
   */
  startBrowserWatch(containerName: string, meta: { agentId: string; agentName: string; agentFilePath: string }): void {
    this.stopBrowserWatch(containerName)
    const record = this.record(containerName)
    // Each poll is a podman exec round-trip into the VM, so poll fast only
    // briefly after start, then back off; downshift for good after the first
    // browser-session emit (only exit/relaunch re-arming remains).
    let fastPollsLeft = BROWSER_WATCH_FAST_POLLS
    const schedule = (delayMs: number): void => {
      const timer = setTimeout(async () => {
        let emitted = false
        const bin = this.podmanBin
        if (bin) {
          const result = await this.exec0(bin, containerExec(containerName, ['sh', '-c', aliveCheck(BROWSER_PROC_PATTERN)
          ]), 10_000)
          this.noteContainerExec(containerName, result)
          const present = result.code === 0 && result.stdout.trim() === 'yes'
          const { run } = record
          const wasPresent = run.browserSeen
          run.browserSeen = present
          // Once per container run: the browser is on demand now, and a
          // reopen (MCP restart, panel click) must not bring back a Computer
          // tab the user closed. The tab can always be reopened by hand.
          if (present && !wasPresent && !run.browserAnnounced) {
            const hostPort = await this.getNovncHostPort(containerName)
            if (hostPort !== null) {
              // Ensure noVNC answers before the UI opens a viewer tab.
              await this.browserReady(containerName).catch(() => {})
              run.browserAnnounced = true
              this.emit('browser-session', {
                agentId: meta.agentId,
                agentName: meta.agentName,
                agentFilePath: meta.agentFilePath,
                containerName,
                hostPort,
                timestamp: Date.now(),
              })
              emitted = true
            }
          }
        }
        // Stop rescheduling if the watch was stopped/replaced during the poll.
        if (record.watcher !== timer) return
        if (fastPollsLeft > 0) fastPollsLeft--
        if (emitted) fastPollsLeft = 0
        schedule(fastPollsLeft > 0 ? BROWSER_WATCH_FAST_MS : BROWSER_WATCH_SLOW_MS)
      }, delayMs)
      timer.unref()
      record.watcher = timer
    }
    schedule(BROWSER_WATCH_FAST_MS)
  }

  stopBrowserWatch(containerName: string): void {
    const record = this.record(containerName)
    clearTimeout(record.watcher)
    record.watcher = undefined
    record.run.browserSeen = false
  }

  /** Install declared Python dependencies only in an agent's managed container. */
  private async ensurePipPackages(bin: string, containerName: string, requested: string[]): Promise<void> {
    const packages = [...new Set(requested.map(value => value.trim()).filter(Boolean))]
    if (packages.length === 0) return
    if (packages.some(value => value.startsWith('-') || value.includes('\0'))) {
      throw new Error('Python package declarations may not contain pip command options.')
    }

    console.log(`[Compute] Ensuring Python packages in ${containerName}: ${packages.join(', ')}`)
    const result = await this.exec0(bin, containerExec(containerName, [
      'python3', '-m', 'pip', 'install', '--disable-pip-version-check', '--break-system-packages',
      ...packages,
    ], { timeout: 300_000 }), 300_000)
    if (result.code !== 0) {
      throw new Error(`Python package installation failed in ${containerName}: ${result.stderr.slice(0, 500)}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Machine management (macOS / Windows)
  // ---------------------------------------------------------------------------

  private async ensureMachine(bin: string): Promise<void> {
    if (process.env.CONTAINER_HOST || process.env.CONTAINER_CONNECTION) return
    const plat = process.platform
    if (plat !== 'darwin' && plat !== 'win32') return

    // Check if any machine is already running. The first list of a session
    // gets a long timeout — waking the VM stack (applehv/WSL) can stall even
    // this cheap call far past the quick budget.
    const listTimeout = this._machineListChecked ? QUICK_EXEC_TIMEOUT_MS : LONG_STATUS_TIMEOUT_MS
    const list = await this.exec0(bin, ['machine', 'list', '--format', '{{.Running}}', '--noheading'], listTimeout)
    this._machineListChecked = true
    if (list.code === 0 && list.stdout.toLowerCase().includes('true')) {
      await this.syncMachineClock(bin)
      return
    }

    // Check if a machine exists but is stopped
    const listNames = await this.exec0(bin, ['machine', 'list', '--format', '{{.Name}}', '--noheading'], QUICK_EXEC_TIMEOUT_MS)
    if (listNames.code === 0 && listNames.stdout.trim()) {
      // Machine exists, start it
      console.log('[Compute] Starting Podman machine…')
      const startRes = await this.exec0(bin, ['machine', 'start'], 120_000)
      if (startRes.code !== 0 && !/already running/i.test(startRes.stderr)) {
        throw new Error(this.explainMachineError('start', startRes.stderr))
      }
      return
    }

    // No machine — init and start
    const { memoryMb, cpus } = machineSize(this._getSettings())
    console.log(`[Compute] Initializing Podman machine (${cpus} CPUs, ${memoryMb}MB RAM)…`)
    const initRes = await this.exec0(bin, ['machine', 'init', '--memory', String(memoryMb), '--cpus', String(cpus)], 180_000)
    if (initRes.code !== 0 && !/already exists/i.test(initRes.stderr)) {
      throw new Error(this.explainMachineError('init', initRes.stderr))
    }
    const startRes = await this.exec0(bin, ['machine', 'start'], 120_000)
    if (startRes.code !== 0 && !/already running/i.test(startRes.stderr)) {
      throw new Error(this.explainMachineError('start', startRes.stderr))
    }
  }

  /**
   * Step the Podman machine clock to the host's when it has drifted past
   * CLOCK_SKEW_TOLERANCE_S (see the constant for why it drifts). Throttled
   * unless `force` — provisioning forces it because apt-get is the first thing
   * that breaks. Best effort: a failure is logged and the caller's own error
   * (apt, TLS) stays the visible one.
   */
  private async syncMachineClock(bin: string, opts: { force?: boolean } = {}): Promise<void> {
    const plat = process.platform
    if (plat !== 'darwin' && plat !== 'win32') return
    if (!opts.force && Date.now() - this._clockCheckedAt < CLOCK_CHECK_INTERVAL_MS) return
    this._clockCheckedAt = Date.now()

    const read = await this.exec0(bin, ['machine', 'ssh', 'date +%s'], 15_000)
    const vmNow = Number(read.stdout.trim())
    if (read.code !== 0 || !Number.isFinite(vmNow)) return
    const skew = Math.round(Date.now() / 1000 - vmNow)
    if (Math.abs(skew) <= CLOCK_SKEW_TOLERANCE_S) return

    const direction = skew > 0 ? 'behind' : 'ahead of'
    console.warn(`[Compute] Podman machine clock is ${Math.abs(skew)}s ${direction} the host — stepping it to host time`)
    const hostNow = Math.round(Date.now() / 1000)
    const step = await this.exec0(bin, ['machine', 'ssh', `sudo date -u -s @${hostNow}`], 15_000)
    if (step.code !== 0) {
      console.warn(`[Compute] Could not step the Podman machine clock: ${(step.stderr || step.stdout).slice(0, 200)}`)
      return
    }
    console.log('[Compute] Podman machine clock stepped to host time')
  }

  /**
   * Convert a raw `podman machine` stderr into a user-friendly message.
   * Recognises WSL-not-installed (Windows) and passes other errors through.
   */
  /**
   * `detail` is the exec error (ENOENT, timeout kill) for failures that leave
   * stderr empty; with neither, the message is the bare "podman machine <op>
   * failed" rather than that text twice.
   */
  private explainMachineError(op: 'init' | 'start', stderr: string, detail?: string): string {
    // wsl.exe prints UTF-16; Node decodes that as interleaved nulls in UTF-8.
    const normalized = stderr.replace(/\u0000/g, '')
    if (process.platform === 'win32' && /Windows Subsystem for Linux is not installed/i.test(normalized)) {
      return 'WSL is required but not installed. Run `wsl --install` in an admin terminal, reboot, then retry.'
    }
    const reason = normalized.trim() || detail?.trim()
    return reason ? `podman machine ${op} failed: ${reason}` : `podman machine ${op} failed`
  }

  // ---------------------------------------------------------------------------
  // One-shot command execution
  // ---------------------------------------------------------------------------

  /**
   * Execute a one-shot shell command inside a named container and return the result.
   * The command is passed to `sh -c`, so pipes, chaining, and redirection work.
   */
  async execInContainer(
    containerName: string,
    cwd: string,
    command: string,
    timeout = 30_000
  ): Promise<{ stdout: string; stderr: string; code: number; timedOut: boolean }> {
    const bin = await this.requirePodman()
    await this.syncMemoryLimit(containerName)
    const start = Date.now()
    const result = await this.exec0(bin, containerExec(containerName, ['sh', '-c', command], { cwd, timeout }), timeout)
    this.noteContainerExec(containerName, result)

    this.recordActivity(containerName, command, start, result, containerName === 'adf-mcp' ? cwd.split('/')[2] : undefined)
    return result
  }

  recordActivity(containerName: string, command: string, start: number, result: { code: number; stdout: string; stderr: string }, agentId?: string): void {
    this._execLog.push({
      agentId,
      timestamp: start,
      containerName,
      command,
      exitCode: result.code,
      stdout: result.stdout.slice(0, LOG_TRUNCATE),
      stderr: result.stderr.slice(0, LOG_TRUNCATE),
      durationMs: Date.now() - start,
    })
    if (this._execLog.length > MAX_EXEC_LOG) {
      this._execLog.splice(0, this._execLog.length - MAX_EXEC_LOG)
    }

  }

  /** Get recent exec log entries, optionally filtered by container name. */
  getExecLog(containerName?: string): ContainerExecLogEntry[] {
    if (!containerName) return [...this._execLog]
    return this._execLog.filter((e) => e.containerName === containerName)
  }

  /** Query live details about a container: processes, packages, workspace, etc. */
  async getContainerDetail(containerName: string, tab?: string): Promise<{
    overview: ContainerOverview | null
    processes: string
    packages: string
    workspace: string
    logs: string
    inspect: string
  }> {
    const bin = await this.findPodman()
    if (!bin) return { overview: null, processes: '', packages: '', workspace: '', logs: '', inspect: '' }

    const read = (section: string, args: string[]) => !tab || tab === section || (tab === 'summary' && section === 'inspect')
      ? this.exec0(bin, args, 10_000)
      : Promise.resolve({ stdout: '', stderr: '' })
    const [processes, packages, workspace, logs, inspectResult, guestLogs] = await Promise.all([
      read('processes', containerExec(containerName, ['sh', '-c', 'ps aux --sort=-start_time 2>/dev/null || ps -ef 2>/dev/null || echo "ps not available"'])),
      read('packages', containerExec(containerName, ['sh', '-c',
        'echo "=== apt ===" && dpkg -l 2>/dev/null | grep "^ii" | wc -l && echo "=== npm global ===" && (ls /root/.npm/_npx 2>/dev/null | head -20 || echo "none") && echo "=== uv tools ===" && (ls /root/.local/share/uv/tools 2>/dev/null | head -20 || echo "none") && echo "=== pip ===" && (pip list --format=columns 2>/dev/null | tail -20 || echo "none")'
      ])),
      read('workspace', containerExec(containerName, ['sh', '-c',
        'echo "=== /workspace ===" && ls -la /workspace/ 2>/dev/null && for d in /workspace/*/; do echo "--- $d ---" && ls -la "$d" 2>/dev/null | head -10; done'
      ])),
      read('logs', ['logs', '--tail', '200', '--timestamps', containerName]),
      read('inspect', ['inspect', containerName]),
      isFirecracker(containerName)
        ? read('logs', containerExec(containerName, ['sh', '-c', 'tail -n 50 /tmp/adf-browser/*.log 2>/dev/null || true']))
        : null,
    ])

    const inspect = inspectResult.stdout
    const raw = parseInspect(inspect)
    const overview: ContainerOverview | null = raw ? {
      id: String(raw.Id ?? ''),
      name: String(raw.Name ?? containerName).replace(/^\//, ''),
      image: String(raw.Config?.Image ?? ''),
      createdAt: typeof raw.Created === 'string' ? raw.Created : undefined,
      startedAt: typeof raw.State?.StartedAt === 'string' ? raw.State.StartedAt : undefined,
      state: String(raw.State?.Status ?? 'unknown'),
      pid: typeof raw.State?.Pid === 'number' ? raw.State.Pid : undefined,
      ipAddress: firstIpAddress(raw.NetworkSettings?.Networks),
      command: Array.isArray(raw.Config?.Cmd) ? raw.Config.Cmd.map(String) : undefined,
      labels: objectStringValues(raw.Config?.Labels),
    } : null

    return {
      overview,
      processes: processes.stdout,
      packages: packages.stdout,
      workspace: workspace.stdout,
      logs: [guestLogs && 'Guest desktop', guestLogs?.stdout, guestLogs && 'VM supervisor', logs.stdout, logs.stderr].filter(Boolean).join('\n'),
      inspect: inspect ? redactedInspectJson(inspect) : '',
    }
  }

  private async assertManagedContainer(bin: string, name: string, opts: { allowLegacy?: boolean } = {}): Promise<Record<string, string>> {
    if (!/^adf-[a-z0-9][a-z0-9_.-]*$/i.test(name)) {
      throw new Error('Refusing lifecycle action for a container outside the ADF namespace.')
    }
    const result = await this.execStatus(bin, ['inspect', name, '--format', '{{json .Config.Labels}}'])
    if (result.code !== 0) {
      throw new Error(`Container "${name}" could not be inspected — it may no longer exist.`)
    }
    // An unlabeled container is either pre-label ADF state or something the
    // user named into the namespace; both are removable only on an explicit,
    // confirmed request (allowLegacy) — never through start/stop automation.
    let labels: Record<string, string> = {}
    try { labels = objectStringValues(JSON.parse(result.stdout)) } catch { /* unlabeled */ }
    if (labels['io.adf.managed'] !== 'true' && !opts.allowLegacy) {
      throw new Error('This container is not labeled as ADF-managed. ADF will not change its lifecycle.')
    }
    return labels
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private async requirePodman(): Promise<string> {
    const bin = await this.findPodman()
    if (!bin) throw new Error('Podman not found — install it (https://podman.io/docs/installation) or start the compute environment in ADF Studio → Settings → Compute.')
    return bin
  }

  /** On `signal` the process is killed, and the call returns once it has ended. */
  protected async exec0(cmd: string, args: string[], timeout = 30_000, signal?: AbortSignal): Promise<ExecResult> {
    const cwd = await podmanCwd(args)
    if (signal?.aborted) return { stdout: '', stderr: INTERRUPTED, code: 1, timedOut: false }
    return new Promise((resolve) => {
      // Exec carries the command's exit status. Only exit 1 from
      // container exists means absent (125 is an engine error).
      const preserveExit = args[0] === 'exec' || (args[0] === 'container' && args[1] === 'exists')
      const child = execFile(cmd, args, { timeout, windowsHide: true, cwd }, (error, stdout, stderr) => {
        signal?.removeEventListener('abort', kill)
        const interrupted = !!error && !!signal?.aborted
        resolve({
          stdout: stdout?.trim() ?? '',
          stderr: interrupted ? INTERRUPTED : stderr?.trim() ?? '',
          code: preserveExit && typeof error?.code === 'number' ? error.code : error ? 1 : 0,
          // execFile only kills the child itself when its timeout (or
          // maxBuffer) fires — killedByTimeout tells the timeout apart from
          // both a real nonzero exit, which otherwise looks identical (code 1,
          // often empty stderr), and output overflowing maxBuffer.
          timedOut: !interrupted && killedByTimeout(error),
        })
      })
      // Windows: podman may be a launcher that started the real one. Elsewhere
      // SIGTERM, as on a timeout, lets podman release the container.
      const kill = (): void => { if (process.platform === 'win32') killTree(child); else child.kill() }
      signal?.addEventListener('abort', kill, { once: true })
    })
  }

  /** Run a cheap status call with the quick timeout; if the call itself timed
   *  out (VM wake latency, not a real failure), retry once with the long
   *  timeout so a slow-but-healthy machine is not misread as "gone". */
  private async execStatus(cmd: string, args: string[]): Promise<ExecResult> {
    const quick = await this.exec0(cmd, args, QUICK_EXEC_TIMEOUT_MS)
    if (!quick.timedOut) return quick
    return this.exec0(cmd, args, LONG_STATUS_TIMEOUT_MS)
  }

  private setStatus(status: ComputeEnvStatus, error?: string): void {
    this.status = status
    this.errorMessage = error
    this.emitStatus()
  }

  private emitStatus(): void {
    this.emit('status-changed', this.getStatus())
  }
}

/**
 * `podman ps --format json` reports creation as a unix timestamp (`Created`);
 * its `CreatedAt` is a human string ("2 days ago") the renderer cannot parse.
 */
function containerCreatedAt(row: any): string | undefined {
  const seconds = typeof row?.Created === 'number' ? row.Created : Number(row?.Created)
  if (Number.isFinite(seconds) && seconds > 0) return new Date(seconds * 1000).toISOString()
  const raw = typeof row?.CreatedAt === 'string' ? row.CreatedAt.trim() : ''
  return raw || undefined
}

/** apt-get reports on stderr with `E:` lines at the end; keep those (plus a
 *  plain hint for the one failure that looks like a network fault but is a
 *  clock fault) instead of the first 500 bytes of warnings. */
function describeAptFailure(result: { stdout: string; stderr: string; timedOut: boolean }): string {
  if (result.timedOut) return 'apt-get did not finish within 10 minutes'
  const text = result.stderr || result.stdout
  const errors = text.split('\n').filter((line) => /^E:/.test(line))
  const detail = (errors.length ? errors.join(' ') : text).slice(-500)
  if (/not valid yet|not yet valid/i.test(text)) {
    return `${detail} (the container clock is behind the host — retry the rebuild once the Podman machine clock is stepped)`
  }
  return detail
}

function parseInspect(value: string): any | null {
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed[0] ?? null : parsed
  } catch {
    return null
  }
}

function redactedInspectJson(value: string): string {
  try {
    const parsed = JSON.parse(value)
    const containers = Array.isArray(parsed) ? parsed : [parsed]
    for (const container of containers) {
      if (Array.isArray(container?.Config?.Env)) {
        container.Config.Env = container.Config.Env.map((entry: unknown) => {
          const text = String(entry)
          const separator = text.indexOf('=')
          return separator < 0 ? text : `${text.slice(0, separator)}=<redacted>`
        })
      }
    }
    return JSON.stringify(Array.isArray(parsed) ? containers : containers[0], null, 2)
  } catch {
    return 'Inspect data could not be parsed safely.'
  }
}

function objectStringValues(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item ?? '')]))
}

function firstIpAddress(networks: unknown): string | undefined {
  if (!networks || typeof networks !== 'object') return undefined
  for (const network of Object.values(networks as Record<string, any>)) {
    if (typeof network?.IPAddress === 'string' && network.IPAddress) return network.IPAddress
  }
  return undefined
}
