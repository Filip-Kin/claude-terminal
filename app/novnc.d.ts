declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, url: string, options?: { shared?: boolean });
    resizeSession: boolean; scaleViewport: boolean; clipViewport: boolean; focusOnClick: boolean; background: string; qualityLevel: number; compressionLevel: number;
    focus(o?: FocusOptions): void; disconnect(): void; clipboardPasteFrom(text: string): void;
    sendKey(keysym: number, code: string | null, down?: boolean): void;
  }
}
