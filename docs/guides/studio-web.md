# Studio in a browser

Browser Studio uses the desktop application's React renderer, stores, styles and
`AdfApi` factory. It connects to the ADF daemon through a same-origin browser
session. Agents, files, providers and compute stay on the daemon's machine.

It is included in `@agentdocumentformat/cli` v0.8.4 and later. To build it
yourself, follow [Run from source](#run-from-source).

## Open locally

With the ADF CLI installed, run:

```sh
adf web
```

This starts the local daemon if needed and opens your default browser with a
short-lived, one-use sign-in link. The browser exchanges it for an HttpOnly
session cookie and removes the link's sign-in code from its address. No access
token needs to be copied, and the desktop app does not need to be installed or
running. Use `adf web --port 7485` for a different local daemon port, or
`adf web --no-daemon` to require an already-running daemon.

In desktop Studio, **Settings → Studio → Connections → Open in browser** is
another way to open the same browser client. Both launch methods sign in to
the local daemon. For a daemon on another computer, use the pairing flow below.

The normal browser URL is <http://127.0.0.1:7385/studio/>. Opening that address
directly shows the sign-in page unless the browser already has a session.

## Run from source

Use the Node.js version required by `package.json`, then:

```sh
npm ci
npm run build:web
npm run adf -- web
```

The CLI and daemon must include browser support. If you already run a daemon
from an older build, update it before launching the browser client.

`npm run build` includes the browser assets in desktop builds. `npm run build:npm`
includes them in the CLI package as well. The daemon serves the compiled assets;
there is no separate production web server to deploy.

For renderer development, start or restart the daemon with the Vite address in
its host allow-list, then start Vite in a second terminal:

```sh
# Terminal 1
ADF_DAEMON_ALLOWED_HOSTS=127.0.0.1:5173 npm run daemon

# Terminal 2
npm run dev:web -- --port 5173 --strictPort
```

Open <http://127.0.0.1:5173/studio/>. To sign in at this development origin, use
the pairing flow described below; a local launch link signs in at the daemon
origin that issued it.
Vite serves `/studio/` and proxies `/web` while preserving the browser's Host
and Origin headers. Set `ADF_WEB_DAEMON_URL` on the Vite command when the daemon
uses a different address. If you change the Vite hostname or port, include that
exact address in `ADF_DAEMON_ALLOWED_HOSTS` when starting the daemon. This keeps
browser requests on one origin; it does not enable cross-origin API access.

For isolated source-build QA, use temporary `ADF_USER_DATA_DIR` and
`ADF_LEASE_DIR` directories, a different `ADF_DAEMON_PORT`, and set
`ADF_TEST_SEAMS=1 ADF_COMPUTE=fake ADF_MACHINE_ID=web-qa ADF_SECRET_STORE=file`.
A separate settings directory alone does not isolate Podman: a daemon using
real compute can affect containers on the host, including during shutdown.
The fake-compute and machine-ID settings are development test seams and are
not supported in packaged builds. Keep the test daemon and its browser session
separate from the desktop app's normal daemon.

## Shared implementation

- `src/renderer/` is the only Studio UI. Features and visual changes belong here.
- `src/shared/adf-api.ts` maps API methods to channels for both clients.
  `src/preload/index.ts` supplies Electron IPC; `src/web/` supplies browser RPC
  and streaming events.
- `src/main/backend/daemon-mode/` supplies the same handlers, document sessions
  and event translation to desktop and browser Studio. Add ordinary daemon
  features there once. The browser client needs no API mapping of its own.
- `src/main/daemon/web/` owns authentication, tab lifecycle and static serving.
  Platform adapters handle browser-only and desktop-only behavior.

Keep native operations behind the injected desktop platform. Browser tabs use
the existing remote folder picker for paths on the daemon and browser file
selection for uploads. Native window operations become browser actions where
possible. Operations that require the desktop application return an explicit
unavailable error.

## Access from another device

On the host computer, enable remote access and open a pairing window:

```sh
adf daemon remote on
adf daemon pair
```

If remote access is paused because the current network has not been allowed,
inspect `adf daemon remote status`, then allow the intended network with
`adf daemon remote allow-network <network-id-or-name>`. Run `adf daemon pair`
again. It prints the browser address and a six-digit code valid for two minutes.
Keep that terminal open.

On the other device, open the printed `/studio/` address and enter the code
and a name for this browser. Back in the host terminal, review the named
request and answer the **Allow** prompt. The code alone does not grant access.
After approval, the browser signs in automatically.

You can also open and approve pairing from desktop Studio's **Settings →
Studio → Connections → Add → Share**. Neither the CLI launcher nor terminal
pairing requires the desktop app.

The pairing flow uses the daemon's existing device permissions and revocation
controls. A paired browser is remembered for up to 30 days through an HttpOnly,
SameSite Strict credential cookie. JavaScript cannot read it; no credential is
put in the URL or browser local storage. Removing that device or turning off
remote access ends its browser access too. Signing out clears the remembered
browser credential. Existing pairing expiry and wrong-code limits apply.

Use HTTPS through your configured reverse proxy for access beyond loopback,
and include its hostname in the daemon's host allow-list. See
[remote daemon access](../cli/remote-daemon.md) for daemon and proxy
configuration.

## Get a private HTTPS link with Tailscale

Connect both devices to the same tailnet. In desktop Studio, open
**Settings → Studio → Connections → Browser Studio**. If prompted, turn on
remote access and allow your tailnet. Choose **Enable HTTPS** and confirm
the Tailscale Serve command. The tailnet must allow HTTPS certificates and
connections to the selected port.

Studio reuses an existing private HTTPS origin dedicated to the daemon.
For a new link it defaults to port 9443 and does not change other routes. The link
looks like `https://machine.tailnet.ts.net:9443/studio/`. **Copy link**
copies that address. **Pair phone** shows a QR code for the same link.
Open it on your phone, install Studio, then select **Show pairing code** on
the computer. Enter the code in the app and approve the named device.

To move a link, choose **Change HTTPS port**, enter a free port, then
**Apply port**. **Use default (9443)** restores the default in the field.
You can also run `adf daemon remote serve on --https-port 9444`. Omitting
`--https-port` keeps an active link or uses 9443 for a new one. The local
daemon port stays the same. After moving, install from the new address,
pair again and enable notifications there.

Tailscale Serve forwards the ADF server, including its authenticated API.
The route persists across restarts. Use **Disable HTTPS** to remove it and
**Devices** to revoke individual devices. Keep the host running for access.

## Install on iPhone

1. Open the host's HTTPS `/studio/` URL in Safari. Tap **Share → Add to Home
   Screen**, keep **Open as Web App** on if offered, then tap **Add**.
2. Launch **ADF Studio** from the Home Screen and pair inside the app using the
   steps above. Safari and the installed app can have separate sign-ins.
3. On iOS 16.4 or newer, tap **Alerts → Notification settings → Enable
   notifications** and allow the system prompt. If you previously declined,
   allow notifications for ADF Studio in iPhone Settings and reopen Studio.

Studio selects the light or dark ADF icon to match Safari's appearance when
you add it. To choose explicitly, open `/studio/?icon=dark`
or `/studio/?icon=light` on the same host before using **Add to Home Screen**.
iOS may keep the original icon until you add Studio again. Check pairing and
notifications in the new copy before removing the old one.

The installed app shows no in-app notices; iOS shows the alerts. The bell shows
pending requests and notification history. The **In-app notices** preference
continues to apply in regular browser tabs and desktop Studio.

The daemon can send approvals, questions and finished-turn alerts
while the app is closed. It needs remote access enabled and outbound HTTPS
access to Apple's push service. Tap a finished-turn alert to open that agent's
conversation. Grouped alerts and alerts whose history was cleared open the
notification list. The Home Screen badge counts pending requests and refreshes
on delivery and when the app connects.

While push is on, each device has its own switches:

- **Approvals**, **Questions** and **Finished turns** choose which alerts it gets.
- **Lock screen previews** adds agent names and message or tool previews. It is
  off by default.

A finished turn sends no alert while that agent is on screen in Studio or the
terminal app, on this device or another. The switches keep their position when you turn push off and
on again; pairing the device again resets them.

**Finished turns in Studio** decides whether completed replies are listed under
the bell and, in a browser tab, shown as in-app notices. It does not change push
alerts.

Turn off alerts in Notification settings or sign out to remove the subscription.
An expired or revoked pairing stops delivery. After pairing again, enable alerts
again. The host stores private signing keys, browser subscriptions and each device's
notification choices in
`browser-push.json` alongside its device registry. Keep this file private.

Studio needs a connection to the daemon to work with agents. If the host is
unreachable, the installed app can show a retry screen. The service worker
caches only that public screen.

## Phones and narrow touch screens

On touch browsers up to 1024 CSS pixels wide, swipe right from the left edge
or tap the top-left menu to open **Agents**. Swipe left from the right edge to
close the list. Agents awaiting an answer or approval come first, followed by
agents doing work. The order stays stable while you use the list.
Choose **All folders** to browse the tree or search across folders. The buttons
below the list open Home, Mesh, Alerts and Settings.

From a conversation or file, swipe left from the right edge to open
**Agent details → Overview**. You can also tap the agent's name in the header.
Swipe right from the left edge of Agent details to return to the same conversation or file.
Tap an `adf-file://` link in a conversation or rich text file to open it in
Studio. Files without a viewer download instead.
Use the loop picker to change conversations or **Files** to switch to an open
file. **Close** returns from a panel without discarding your draft. Tap the
bell for notifications. On Home, **Agent options** contains the template,
provider, model and destination folder. On Mesh, **Map info** shows fleet
activity and the map legend. Select an agent and tap **More** for commands.

Chat fills the workspace. These choices do not change desktop layout
preferences. Inputs follow the visible viewport as the keyboard opens. Pinch zoom
remains available. Return inserts a new line in chat. Tap Send to submit.

Markdown files open in reading mode. On narrow screens, wide tables with
column headings appear as labeled cards. Tap **Edit** to see the formatting
tools and the original table layout. Tap **Done** to return to reading mode.

In **Agent details → Overview**, the **Status** section shows save state and the
current loop's model and context usage. Tap **Model** to open configuration or
**Context** for a breakdown. **Logs** and **Tasks** open full-screen. Close either
to return to Overview.

For agents with a homepage, **Website** opens the agent's mesh site. Studio
uses the host you connected to and the mesh server's port. If you use Tailscale,
the phone also needs to be able to reach that port on your tailnet.

**Studio** controls are available in Overview and in **Settings → Sections**.
**Stop all** affects every agent and the mesh on the selected server. On
supported devices, choose **More → Keep screen awake** while watching an agent
or the mesh.

To share an agent, open its menu in **Agents**, choose **Share**, pick
**Agent only** or **With history**, tap **Prepare to share**, then
**Share copy**. Changing the choice or **Lineage** discards a prepared copy. You can also
download a copy. Both choices include the agent's memory and files, and
**With history** adds its chats and messages, so check the recipient. See
[Before you send an agent](security-and-identity.md#before-you-send-an-agent).

A server that predates the choice sends history in every copy. Browser Studio
refuses an **Agent only** copy from such a server. Update the ADF server, or
choose **With history**.

In all browser layouts, sign out through **Settings → Connections → Browser
session → Sign out**. The connection banner appears only while reconnecting
or reporting a session error.

## Browser differences

The renderer is shared, but browser Studio does not yet support every desktop
integration:

- Each browser session connects to one daemon. To use another daemon, open its
  Studio URL; the desktop client's saved multi-server connections are not used.
- ChatGPT subscription sign-in and MCP authorization steps that require a
  desktop callback or native dialog are unavailable in the browser UI. Set up
  ChatGPT through [CLI sign-in](../cli/models-and-providers.md) or desktop
  Studio on the host; existing daemon credentials remain usable. Grok provides
  its manual device-code flow.
- Native menus, app updates, OS keychain prompts and owner-identity import are
  available only in the desktop app; [CLI identity commands](../cli/identity-and-security.md)
  can set up the host owner without desktop Studio. Native file dragging and adding host files to templates
  are unavailable. Agent windows open as browser tabs.
- Uploads use browser file selection, with a 24 MiB limit per file. Internal
  files and shared agent copies download through the browser. Folder selection
  uses the daemon's existing remote picker; paths refer to the daemon's machine.
- Recovering queued messages from a closed agent tab requires browser Web Locks
  (normally available on HTTPS and localhost). Without them, Studio leaves the
  saved queue untouched and reports that automatic handover is unavailable, so
  two browser tabs cannot submit the same messages.

Sessions expire eight hours after sign-in and are also lost when the daemon
restarts or you sign out. A remembered paired browser can establish a new
session automatically while its 30-day credential remains valid. After that
credential expires, is revoked, or is cleared by signing out, repeat pairing
and host approval. Local launch links do not create remembered credentials:
run `adf web` or use **Open in browser** again to renew a local sign-in.

The installed app starts with **System** and follows the device's light or dark
appearance until you choose a theme. Browser Studio saves the theme, font,
agent avatars, browser UI scale and in-app notice preference in local storage
for this site and signed-in identity. They survive closing the app, updates
and session renewal. Clearing site data or pairing as a new device starts
fresh. Desktop Studio keeps its own preferences.

The daemon keeps the notification choices of a paired device across sessions.
Daemon settings and saved agent files remain persistent. Browser recovery
copies of unsaved text are stored separately in that browser's local storage,
under the signed-in identity. They remain available after signing in again
with the same identity. Queued messages and tab records belong to one sign-in
session and are not copied to another automatically. Before an open tab renews
its session or signs out, it keeps pending message text and attachments as
`queued-messages.json` recovery copies. Use **Download copies** in the recovery
notice to review them and send any still-needed messages manually. Check the
conversation first because an interrupted request may already have been
accepted. Anyone with access to that browser profile can inspect the
unencrypted recovery copies.

Changing appearance updates other tabs sharing the same local preferences. A tab
left open across a replacement sign-in must reload before it can write to the
daemon again.

Signing out closes the browser session immediately. A disconnected tab is
released after five minutes without activity. Neither action shuts down the
daemon or stops its agents. The browser does not run the agent runtime on the
iPad or browser device.

## Troubleshooting

- **`adf web` is unknown or `/studio/` is missing:** update the CLI on the
  daemon host (`npm i -g @agentdocumentformat/cli@latest`). From source, run `npm run build:web` before
  `npm run adf -- web`. Restart an older running daemon after updating it.
- **The local address shows a sign-in page:** run `adf web` on that machine.
  Opening `/studio/` directly does not create a session. A launch link expires
  after 60 seconds and can be used once; rerun the command if it has expired.
- **Another device cannot connect:** use the address printed by
  `adf daemon pair`, not `localhost` or `127.0.0.1`, which refer to the device
  running the browser. Check `adf daemon remote status` for the listening
  address and allowed network. For an HTTPS address, see
  [Tailscale](#get-a-private-https-link-with-tailscale) or use a reverse proxy.
- **Pairing is waiting or expired:** keep the host's `adf daemon pair` terminal
  open and approve the named request there. Start a new pairing window for a
  fresh two-minute code. Browser sign-in does not accept a daemon access token.
- **A session expired or the daemon restarted:** paired browsers reconnect
  while their remembered credential remains valid. For a local launch, run
  `adf web` again. Review recovered queued messages before resending them.
