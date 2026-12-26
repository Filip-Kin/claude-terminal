// The page of the browser-desk container (browser.filipkin.com): a full-window noVNC view with the panel's keys
// and clipboard. Build: bun build app/desk.ts --minify --outfile ~/browser-desk/web/desk.js
import RFB from "@novnc/novnc";
import { attachKeys, Clipboard } from "./vnc-keys";

const el = document.getElementById("screen")!, state = document.getElementById("state")!;
let rfb: RFB | null = null, clip: Clipboard | null = null;
function connect(): void {
  const r = new RFB(el, `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/websockify`, { shared: true }), c = new Clipboard(r);
  r.scaleViewport = true; r.resizeSession = true; r.qualityLevel = 8;
  r.addEventListener("connect", () => { rfb = r; clip = c; state.hidden = true; r.focus({ preventScroll: true }); });
  r.addEventListener("clipboard", (e) => c.arrived((e as CustomEvent<{ text: string }>).detail.text));
  r.addEventListener("disconnect", () => { rfb = null; clip = null; state.hidden = false; setTimeout(connect, 2000); });
}
attachKeys(el, () => rfb, () => clip);
connect();
