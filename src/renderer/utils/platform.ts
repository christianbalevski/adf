/**
 * Platform-aware modifier-key labels: ⌘/⌥/⇧ glyphs are meaningless on
 * Windows/Linux keyboards, which label the same keys Ctrl and Alt. App
 * shortcuts check the platform's command modifier only (`isPrimaryModifier`
 * in keyboard.ts with IS_MAC): ⌘ on macOS, Ctrl elsewhere.
 */
const platform = globalThis.window?.adfApi?.platform
export const IS_WEB = platform === 'web'
export const IS_MAC = platform === 'darwin' || (IS_WEB && /Mac|iPhone|iPad|iPod/.test(navigator.platform))
export const IS_WINDOWS = platform === 'win32'

/** Menu label for `revealInFolder`, named after the OS file manager. */
export const REVEAL_IN_FOLDER_LABEL = IS_WEB ? 'Copy path on daemon' : IS_WINDOWS
  ? 'Show in Explorer'
  : IS_MAC
    ? 'Reveal in Finder'
    : 'Show in file manager'

/** Primary command modifier: ⌘ on mac, Ctrl elsewhere. */
export const MOD_KEY = IS_MAC ? '⌘' : 'Ctrl'
/** Alternate modifier: ⌥ on mac, Alt elsewhere. */
export const ALT_KEY = IS_MAC ? '⌥' : 'Alt'
/** Shift: the glyph reads fine on mac, the word elsewhere. */
export const SHIFT_KEY = IS_MAC ? '⇧' : 'Shift'
