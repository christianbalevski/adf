import type { MouseEvent } from 'react'

/**
 * For a button that accepts or claims: the second click of a double click may
 * have been meant for the button that was in its place before. A click by
 * keyboard has detail 0.
 */
export const firstClick = (run: () => unknown) => (event: MouseEvent): void => {
  if (event.detail > 1) return
  void run()
}
