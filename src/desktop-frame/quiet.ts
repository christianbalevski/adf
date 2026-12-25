/** For the page's own faults. */
export const logError = console.error.bind(console)
// First import of viewer.ts: noVNC takes these two when it loads. It logs what a
// container sends, as often as it sends it, and every line would reach Studio.
console.warn = console.error = () => {}
window.addEventListener('error', (e) => e.preventDefault())
window.addEventListener('unhandledrejection', (e) => e.preventDefault())
