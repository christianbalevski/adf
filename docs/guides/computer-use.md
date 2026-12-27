---
type: guide
description: How an agent drives its own desktop — look at the screen, click, type, open apps and files, share the screen with its principal — using compute_exec, fs_transfer, xdotool, scrot and xclip
see_also:
  - browser.md — the managed Chromium on the same desktop, Playwright automation, sign-in handoff
  - compute.md — enabling the isolated container the desktop runs in, approvals for compute_exec
  - documents-and-files.md — the VFS and fs_transfer
  - ../knowledge/desktop-apps.md — recipe for a native application end to end
---

# Computer Use

Your isolated container has a Linux desktop (X display `:99`, one workspace, a session D-Bus): a panel with an application menu, a file manager, a terminal and the managed Chromium, plus a text editor (Mousepad) in the menu. Your principal sees the same screen in the **Computer** tab. Everything below runs through `compute_exec` on the isolated target; `DISPLAY` is already set for you.

## The loop: look, act, look again

Desktop control is coordinate based. For each action, take a screenshot, read the image, and act. Then take another screenshot to check the result.

```text
compute_exec({ command: "mkdir -p /workspace/shots && scrot -o /workspace/shots/1.png", target: "isolated" })
fs_transfer({ from: "isolated", to: "vfs", path: "shots/1.png", save_as: "shots/1.png" })
→ open shots/1.png and read the screen
compute_exec({ command: "xdotool mousemove 412 233 click 1", target: "isolated" })
compute_exec({ command: "scrot -o /workspace/shots/2.png", target: "isolated" })
```

`target` exists only when you have more than one environment; if isolated is your only one, omit it.

The desktop has the size of the Computer tab, so coordinates from an old screenshot are wrong after your principal resizes the window. `xdotool getdisplaygeometry` prints the current size; if it changed, take a new screenshot before clicking.

## Seeing what is there without a screenshot

Window titles need no image and are often sufficient:

```text
xdotool search --onlyvisible --name '' getwindowname %@        # every visible window
xdotool getactivewindow getwindowname                           # what has focus
xdotool search --onlyvisible --name 'Sign in' getwindowgeometry # where a window is
```

A running process does not prove that its window is visible. Take a screenshot when you need to know.

## Acting

```text
xdotool mousemove 640 400 click 1          # left click (3 = right, 4/5 = scroll up/down)
xdotool mousemove 100 100 mousedown 1 mousemove 500 300 mouseup 1   # drag
xdotool type --delay 20 'hello'            # type text (ASCII)
xdotool key ctrl+l                         # key chords
xdotool key Return  |  key Escape  |  key alt+F4  |  key alt+Tab
xdotool search --onlyvisible --name 'Mousepad' windowactivate --sync   # focus a window first
```

For long text, or text with non-ASCII characters, use the clipboard instead of `type`. A process owns the clipboard, and the child processes of a one-shot `compute_exec` end with it, so the owner has to be detached:

```text
setsid -f sh -c "printf '%s' 'Ünïcödé, long text…' | xclip -selection clipboard" && sleep 0.3 && xdotool key ctrl+v
```

To read the clipboard, use `xclip -selection clipboard -o`. It works while an owner is still running (an application that copied, or your detached `xclip`).

## Opening applications

The panel launchers are also commands. With `setsid -f`, a GUI program keeps running after the one-shot `compute_exec` that started it:

```text
adf-browser start https://example.com                       # the managed browser (returns once it is up)
setsid -f lxterminal --working-directory=/workspace </dev/null >/dev/null 2>&1
setsid -f mousepad /workspace/notes.md </dev/null >/dev/null 2>&1
setsid -f pcmanfm /workspace </dev/null >/dev/null 2>&1
```

Anything else the task needs can be installed with `apt-get update && apt-get install -y <package>` (the package lists are cleared after provisioning, so `update` is required); it appears in the application menu automatically. Whether that command runs without approval depends on your compute policy (see [Compute Environments](compute.md)).

## Files

The desktop's working folder is `/workspace`. It is not the VFS: move inputs in and results out with `fs_transfer`, and check the result before relying on it. Images, PDFs and HTML open in the managed browser, so viewing a rendered file is one command:

```text
adf-browser start file:///workspace/report.pdf
```

## Browser versus desktop

For web pages use the Playwright MCP server: it reads the DOM and needs no coordinates. Use `xdotool` for what the DOM does not cover: a native file chooser, a print dialog, a popup window you cannot address, another application. In a file chooser, a path and Return are usually sufficient. Focus the window in one call and send keys in separate ones: chaining `key` or `type` after `search` targets that window directly, which switches xdotool to synthetic events that Chromium and most toolkits ignore.

```text
xdotool search --onlyvisible --name 'Open File' windowactivate --sync
xdotool key ctrl+l
xdotool type '/workspace/inputs/photo.png'
xdotool key Return
```

The browser opens on demand and stays closed once closed. If a browser tool fails, `adf-browser status` shows whether the browser is running; `adf-browser start` opens it again, and so does restarting the browser MCP server (`mcp_restart`, off by default: `tools.mcp_restart.enabled` to request).

## Sharing the screen

You and your principal use the same desktop and the same mouse pointer. Say when you are about to control the desktop, and stop while they control it. Sign-in, CAPTCHA, MFA, passkeys and other security checks are theirs: ask them to take over in the Computer tab and resume only after they say it is done. Never type their credentials.

## What to trust

Check results with screenshots and application output. A successful `xdotool` exit code means only that the event was sent. No print system or audio is installed and GPU acceleration is unverified; Chromium's own Save as PDF still works.
