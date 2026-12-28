/** Width of the drag handle between the workspace and the dock. */
const HANDLE = 4
/** Below this width of the chat column the Overview folds. */
export const CHAT_MIN_WIDTH = 520
/** The extra width that unfolds it, so a resize around the limit does not flicker. */
export const UNFOLD_MARGIN = 32

/** Whether the Overview is folded to leave the chat room beside it, all widths in pixels. */
export function overviewFolds(workspace: number, dock: number, folded: boolean): boolean {
  return workspace - dock - HANDLE < CHAT_MIN_WIDTH + (folded ? UNFOLD_MARGIN : 0)
}
