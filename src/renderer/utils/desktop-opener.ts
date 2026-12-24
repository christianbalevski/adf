import type { OpenDesktop } from '../../shared/desktop-frame'
import { openDesktopFrame } from './desktop-frame'

/**
 * How the Computer tab opens a desktop: the desktop app in a frame. Browser
 * Studio sets its own (src/web/main.tsx), as it does the media resolver, and
 * loads it with the first Computer tab.
 */
let load: () => Promise<OpenDesktop> = async () => openDesktopFrame
export function setDesktopOpener(next: () => Promise<OpenDesktop>): void { load = next }
export function desktopOpener(): Promise<OpenDesktop> { return load() }
