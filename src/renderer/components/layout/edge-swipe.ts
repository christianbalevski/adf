// A thumb often lands a little inside the glass. Keep the smaller edge on
// other surfaces, especially the map where horizontal drags pan the canvas.
const STANDARD = { edge: 24, travel: 0.32, maxTravel: 150, flick: 44, speed: 0.45 }
const LOOP = { edge: 48, travel: 0.19, maxTravel: 92, flick: 32, speed: 0.30 }
const SLOP = 7

// The side names the drawer. Dismissal starts at its opposite edge.
type Swipe = 'open-left' | 'open-right' | 'dismiss-left' | 'dismiss-right'

/** Track an edge pull without putting pointer coordinates into React state.
 * Only the preview is visible during a drag. Modal focus starts on commit. */
export function attachEdgeSwipe(
  workspace: HTMLElement,
  drawer: HTMLElement,
  preview: (visible: boolean) => void,
  commitSwipe: () => void,
  swipe: Swipe = 'open-left',
): () => void {
  const dismiss = swipe === 'dismiss-left' || swipe === 'dismiss-right'
  const fromRight = swipe === 'open-right' || swipe === 'dismiss-left'
  const direction = fromRight ? -1 : 1
  const surface = dismiss ? drawer : workspace
  const transform = (progress: number) => {
    const x = direction * (dismiss ? progress : progress - 1)
    return `translate3d(${x * 100}%,0,0)`
  }
  let tracking = false
  let pulling = false
  let startX = 0
  let startY = 0
  let startTime = 0
  let width = 0
  let distance = 0
  let thresholds = STANDARD
  let settling: Animation | undefined

  function stopTracking() {
    tracking = false
    window.removeEventListener('touchmove', move, { capture: true })
    window.removeEventListener('touchend', end, { capture: true })
    window.removeEventListener('touchcancel', cancel, { capture: true })
    window.removeEventListener('blur', cancel)
  }

  function reset() {
    settling?.cancel()
    settling = undefined
    drawer.style.transform = ''
    if (!dismiss) preview(false)
  }

  function settle(commit: boolean) {
    stopTracking()
    if (!pulling) return
    pulling = false
    const from = drawer.style.transform
    const to = transform(commit ? 1 : 0)
    const animate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const slide = animate ? drawer.animate([{ transform: from }, { transform: to }], {
      duration: commit ? 210 : 150, easing: 'cubic-bezier(.2,.75,.25,1)',
    }) : undefined
    const finish = () => {
      reset()
      if (commit) commitSwipe()
    }
    // Opening transfers focus immediately. Keep a closing drawer mounted
    // and modal until it has finished sliding out.
    if (slide && (!commit || dismiss)) {
      drawer.style.transform = to
      settling = slide
      slide.onfinish = () => { if (settling === slide) finish() }
    } else finish()
  }

  function cancel() { settle(false) }

  function start(event: TouchEvent) {
    // A virtualized row can disappear before its touchend reaches the window.
    // Recover on the next single touch without discarding that swipe too.
    if (tracking) cancel()
    const touch = event.touches[0]
    if (event.touches.length !== 1 || event.defaultPrevented || surface.inert) return
    const inset = fromRight ? window.innerWidth - touch.clientX : touch.clientX
    if (inset > LOOP.edge) return
    const target = event.target
    if (!(target instanceof Element)) return
    thresholds = !dismiss && target.closest('[data-mobile-loop]') ? LOOP : STANDARD
    if (inset > thresholds.edge || (window.visualViewport?.scale ?? 1) > 1.01 ||
        window.getSelection()?.isCollapsed === false || target.closest(
      'input, textarea, select, [role=slider], [role=menu], dialog, [inert]',
    )) return
    const dialog = target.closest('[role=dialog]')
    if (dialog && dialog !== surface) return
    // A file editor can fill both edges. Exclude other editable
    // controls (e.g. the composer), and always defer to a text selection.
    const editable = target.closest('[contenteditable=true]')
    if (editable && !editable.matches('.ProseMirror, .cm-content')) return
    if (document.querySelector('dialog[open], [role=menu]:not([hidden])')) return
    if (!dismiss && document.querySelector('[aria-modal=true]')) return
    // Scroll code blocks and tab strips until they reach the relevant end.
    for (let node: Element | null = target; node; node = node.parentElement) {
      const remaining = fromRight ? node.scrollWidth - node.clientWidth - node.scrollLeft : node.scrollLeft
      if (remaining > 1 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowX)) {
        // WebKit can count the vertical scrollbar as horizontal overflow
        // even when the rows fit the full width of the container.
        const gutterOnly = node instanceof HTMLElement && node.scrollHeight > node.clientHeight && node.scrollWidth <= node.offsetWidth
        if (!gutterOnly) return
      }
      if (node === surface) break
    }

    if (settling) reset()
    tracking = true
    distance = 0
    startX = touch.clientX
    startY = touch.clientY
    startTime = event.timeStamp
    width = window.innerWidth
    // Keep the rest of the viewport free of blocking touchmove listeners.
    window.addEventListener('touchmove', move, { capture: true, passive: false })
    window.addEventListener('touchend', end, { capture: true })
    window.addEventListener('touchcancel', cancel, { capture: true })
    window.addEventListener('blur', cancel)
  }

  function follow(touch: Touch, event: TouchEvent) {
    const dx = (touch.clientX - startX) * direction
    const dy = Math.abs(touch.clientY - startY)
    if (!pulling) {
      if (Math.max(Math.abs(dx), dy) < SLOP) return
      if (dx <= -SLOP || event.timeStamp - startTime > 450) { cancel(); return }
      // A diagonal first sample is often a thumb rolling onto the glass.
      // Wait for intent instead of discarding the entire gesture.
      if (dx < SLOP || dx < dy * 1.1) {
        if (dy >= 12 && dy > dx * 1.25) cancel()
        return
      }
      pulling = true
      if (!dismiss) preview(true)
    }
    if (event.cancelable) event.preventDefault()
    if (event.type === 'touchmove') event.stopPropagation()
    distance = Math.max(0, Math.min(dx, width))
    drawer.style.transform = transform(distance / width)
  }

  function move(event: TouchEvent) {
    // The transcript reserves horizontal gestures with touch-action. WebKit
    // can still deliver moves it has marked as non-cancelable.
    if (event.touches.length !== 1 || (!event.cancelable && thresholds !== LOOP) || width !== window.innerWidth) { cancel(); return }
    follow(event.touches[0], event)
  }

  function end(event: TouchEvent) {
    if (event.touches.length || width !== window.innerWidth) { cancel(); return }
    // A quick flick can travel most of its distance after the last move.
    const release = event.changedTouches?.[0]
    if (release && (pulling || (release.clientX - startX) * direction >= thresholds.flick)) follow(release, event)
    const flick = distance >= thresholds.flick && distance / Math.max(1, event.timeStamp - startTime) >= thresholds.speed
    settle(flick || distance >= Math.min(width * thresholds.travel, thresholds.maxTravel))
  }

  surface.addEventListener('touchstart', start, { capture: true, passive: true })
  return () => {
    surface.removeEventListener('touchstart', start, { capture: true })
    stopTracking()
    if (pulling || settling) reset()
  }
}
