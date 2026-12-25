/** The part of noVNC's RFB client the Computer tab uses (@novnc/novnc ships no declarations). */
declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, url: string, options?: { wsProtocols?: string[] })
    scaleViewport: boolean
    resizeSession: boolean
    background: string
    qualityLevel: number
    compressionLevel: number
    disconnect(): void
    focus(): void
    /** To the desktop's clipboard. What is copied there arrives as a `clipboard` event (detail.text). */
    clipboardPasteFrom(text: string): void
  }
}
