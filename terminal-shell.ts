// One shell in tmux (terminal.ts manages them). The server talks to tmux in control mode: every byte the
// shell writes arrives as it was written, so the panel's own scrollback, selection and copy work, and no
// PTY of ours is needed. tmux keeps the shell alive without us.
//
// The shell marks the start and end of each command with an escape sequence that no terminal shows
// (RC below). That is how a tool call knows when its command ended and with which code.
import { readFileSync } from "node:fs";
import type { Subprocess } from "bun";

export const RC = String.raw`# claude-terminal: an ordinary login bash, plus marks around each command (terminal-shell.ts).
[ -f /etc/profile ] && . /etc/profile
for _ct_f in ~/.bash_profile ~/.bash_login ~/.profile; do [ -f "$_ct_f" ] && { . "$_ct_f"; break; }; done
unset _ct_f
# near the memory limit the system takes a command before a chat
echo 800 > /proc/self/oom_score_adj 2>/dev/null
set +H
_ct_n=$CT_TERM_NONCE; unset CT_TERM_NONCE
_ct_done() { local e=$?; printf '\033]7337;ct;%s;D;%d\007' "$_ct_n" "$e"; return $e; }
# takes away a half typed line before a tool types its command; it is typed again afterwards
_ct_take() { printf '\033]7337;ct;%s;L;%s\007' "$_ct_n" "$(printf '%s' "$READLINE_LINE" | base64 | tr -d '\n')"; READLINE_LINE=; READLINE_POINT=0; }
bind -x '"\e[7337~": _ct_take'
bind 'set enable-bracketed-paste on'
PS0="\\e]7337;ct;$_ct_n;C\\a$PS0"
if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a"* ]]; then PROMPT_COMMAND=(_ct_done "\${PROMPT_COMMAND[@]}")
else PROMPT_COMMAND="_ct_done\${PROMPT_COMMAND:+;\$PROMPT_COMMAND}"; fi
`.replace(/\\\$/g, "$");

const PROBE = "\x1b[7337~";
export const HISTORY = 20_000; // lines tmux keeps
const REPLAY = 5_000;          // lines a new viewer gets
const HEAD = 48 * 1024, TAIL = 128 * 1024, TEXT_HEAD = 8_000, TEXT_TAIL = 22_000;
const enc = new TextEncoder(), dec = new TextDecoder();

export type Tmux = (args: string[], stdin?: string) => Promise<{ code: number; out: string; err: string }>;
export type Viewer = { send(bytes: Uint8Array): void; end(): void };
export type RunResult = { state: "done" | "running" | "ended" | "busy"; exit?: number; output: string; started: boolean };

// #region output as text
/** What a person would read: no escape sequences, a progress line as its last state. */
export function plain(s: string): string {
  return s
    .replace(/\x1b[\]P_^Xk][\s\S]*?(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[ -/]*[0-~]/g, "")
    .replace(/\r+\n/g, "\n")
    .split("\n").map((l) => { const parts = l.split("\r"); let out = parts.pop()!; while (!out && parts.length) out = parts.pop()!; while (/[^\x08]\x08/.test(out)) out = out.replace(/[^\x08]\x08/g, ""); return out; }).join("\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
export function capText(s: string, head = TEXT_HEAD, tail = TEXT_TAIL): string {
  return s.length <= head + tail ? s : `${s.slice(0, head)}\n[… ${s.length - head - tail} characters left out …]\n${s.slice(-tail)}`;
}
// The first and last bytes of an output of any size.
class Capture {
  private head: Uint8Array[] = []; private headLen = 0; private tail: Uint8Array[] = []; private tailLen = 0; private dropped = 0;
  add(b: Uint8Array): void {
    if (this.headLen < HEAD) { const n = Math.min(b.length, HEAD - this.headLen); this.head.push(b.slice(0, n)); this.headLen += n; b = b.subarray(n); }
    if (!b.length) return;
    this.tail.push(b.slice()); this.tailLen += b.length;
    while (this.tail.length > 1 && this.tailLen - this.tail[0].length >= TAIL) { const x = this.tail.shift()!; this.tailLen -= x.length; this.dropped += x.length; }
  }
  text(): string {
    const head = dec.decode(Buffer.concat(this.head)), tail = dec.decode(Buffer.concat(this.tail));
    if (!this.dropped) return capText(plain(head + tail).replace(/\n$/, ""));
    return `${plain(head).slice(0, TEXT_HEAD)}\n[… about ${Math.round((this.dropped + HEAD + TAIL - TEXT_HEAD - TEXT_TAIL) / 1024)} KB left out …]\n${plain(tail).replace(/\n$/, "").slice(-TEXT_TAIL)}`;
  }
}
// #endregion

type Run = { capture: Capture; started: boolean; done: Promise<void>; finish: () => void; exit?: number; ended?: boolean; saved: string };

export class Shell {
  private proc!: Subprocess<"pipe", "pipe", "ignore">;
  private replies: ((lines: Uint8Array[], failed: boolean) => void)[] = [];
  private block: { id: string; mine: boolean; lines: Uint8Array[] } | null = null;
  private carry = Buffer.alloc(0);   // an unfinished control line
  private mark = Buffer.alloc(0);    // an unfinished mark in the shell's output
  private prefix: Buffer;
  private probe: ((line: string) => void) | null = null;
  private current: Run | null = null;
  private typing = false;            // a tool is typing its command
  private running = false;           // between a start and an end mark
  readonly viewers = new Set<Viewer>();
  pane = ""; pid = 0; usedAt = Date.now(); closed = false;
  cols = 120; rows = 32;

  constructor(public name: string, public chat: string | null, nonce: string, private tmux: Tmux, private argv: string[], private env: Record<string, string>, private onEnd: () => void) {
    this.prefix = Buffer.from(`\x1b]7337;ct;${nonce};`);
  }

  // #region control mode
  async attach(): Promise<void> {
    this.proc = Bun.spawn([...this.argv, "-C", "attach-session", "-t", `=${this.name}`], { env: this.env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const first = new Promise<void>((ok) => this.replies.push(() => ok()));
    void this.read().catch((e) => console.error("[terminal] control read:", e)).finally(() => this.end());
    await Promise.race([first, this.proc.exited.then(() => { throw new Error("tmux did not attach"); })]);
    const [pane, pid, cols, rows] = (await this.command(`display-message -p "#{pane_id} #{pane_pid} #{window_width} #{window_height}"`))[0].split(" ");
    this.pane = pane; this.pid = Number(pid); this.cols = Number(cols); this.rows = Number(rows);
  }
  private async read(): Promise<void> {
    for await (const chunk of this.proc.stdout) {
      const data = this.carry.length ? Buffer.concat([this.carry, chunk]) : Buffer.from(chunk);
      let from = 0;
      for (let at = data.indexOf(10); at >= 0; from = at + 1, at = data.indexOf(10, from)) this.line(data.subarray(from, at));
      this.carry = Buffer.from(data.subarray(from));
    }
  }
  private line(l: Buffer): void {
    if (this.block) {
      const s = l[0] === 37 ? l.toString() : ""; // %
      if ((s.startsWith("%end ") || s.startsWith("%error ")) && s.split(" ")[2] === this.block.id) {
        const b = this.block; this.block = null;
        if (b.mine) this.replies.shift()?.(b.lines, s.startsWith("%error"));
      } else this.block.lines.push(Buffer.from(l));
      return;
    }
    if (l.subarray(0, 8).toString() === "%output ") { const at = l.indexOf(32, 8); if (at > 0 && l.subarray(8, at).toString() === this.pane) this.output(unescape(l.subarray(at + 1))); return; }
    const s = l.toString();
    // The reply to the attach itself carries flag 0, but it is the first one we wait for.
    if (s.startsWith("%begin ")) { const [, , id, flags] = s.split(" "); this.block = { id, mine: flags === "1" || !this.pane, lines: [] }; }
    else if (s.startsWith("%exit")) this.end();
  }
  private command(cmd: string): Promise<string[]> {
    return new Promise((ok, no) => {
      if (this.closed) return no(new Error("The shell ended"));
      this.replies.push((lines, failed) => { const out = lines.map((x) => dec.decode(x)); if (failed) no(new Error(out.join(" ") || "tmux refused")); else ok(out); });
      this.write(cmd + "\n");
    });
  }
  private write(s: string): void { if (this.closed) return; this.proc.stdin.write(s); void this.proc.stdin.flush(); }
  private end(): void {
    if (this.closed) return;
    this.closed = true;
    for (const r of this.replies.splice(0)) r([enc.encode("The shell ended")], true);
    if (this.current) { this.current.ended = true; this.current.finish(); }
    for (const v of this.viewers) v.end();
    this.viewers.clear();
    this.proc.kill();
    this.onEnd();
  }
  detach(): void { this.closed = true; this.proc.kill(); }
  // #endregion

  // #region output
  private output(bytes: Buffer): void {
    this.usedAt = Date.now();
    for (const v of this.viewers) v.send(bytes);
    let data = this.mark.length ? Buffer.concat([this.mark, bytes]) : bytes;
    this.mark = Buffer.alloc(0);
    const text = (b: Buffer) => { if (b.length && this.current?.started && this.current.exit === undefined) this.current.capture.add(b); };
    for (;;) {
      const at = data.indexOf(this.prefix);
      if (at < 0) break;
      const end = data.indexOf(7, at);
      if (end < 0) { text(data.subarray(0, at)); this.mark = Buffer.from(data.subarray(at)); return; }
      text(data.subarray(0, at));
      this.marked(data.subarray(at + this.prefix.length, end).toString());
      data = data.subarray(end + 1);
    }
    // the start of a mark may be at the end of this piece
    const esc = data.lastIndexOf(27);
    if (esc >= 0 && this.prefix.subarray(0, data.length - esc).equals(data.subarray(esc))) { this.mark = Buffer.from(data.subarray(esc)); data = data.subarray(0, esc); }
    text(data);
  }
  private marked(m: string): void {
    const [kind, value = ""] = m.split(";");
    const run = this.current;
    if (kind === "C") { this.running = true; if (run && !this.typing) run.started = true; }
    else if (kind === "D") {
      this.running = false;
      if (!run?.started || run.exit !== undefined) return;
      run.exit = Number(value);
      if (run.saved) void this.paste(run.saved).catch((e) => console.error("[terminal] typed line not put back:", e));
      run.finish();
    } else if (kind === "L") this.probe?.(Buffer.from(value, "base64").toString());
  }
  // #endregion

  // #region input
  /** Bytes as if typed. */
  input(data: string | Uint8Array): void {
    this.usedAt = Date.now();
    const b = typeof data === "string" ? enc.encode(data) : data;
    for (let i = 0; i < b.length; i += 256) this.write(`send-keys -t ${this.pane} -H ${[...b.subarray(i, i + 256)].map((x) => x.toString(16).padStart(2, "0")).join(" ")}\n`);
    for (let i = 0; i < b.length; i += 256) this.replies.push(() => {});
  }
  /** Pasted text: in brackets when the program asked for that, so that lines do not run one by one. */
  async paste(text: string): Promise<void> {
    this.usedAt = Date.now();
    const buffer = `ct-${this.name}-${crypto.randomUUID().slice(0, 8)}`;
    const load = await this.tmux(["load-buffer", "-b", buffer, "-"], text);
    if (load.code) throw new Error(load.err || "Paste failed");
    await this.command(`paste-buffer -p -d -b ${buffer} -t ${this.pane}`);
  }
  async keys(names: string[]): Promise<void> {
    this.usedAt = Date.now();
    const r = await this.tmux(["send-keys", "-t", this.pane, "--", ...names]);
    if (r.code) throw new Error(r.err || "Keys not sent");
  }
  async resize(cols: number, rows: number): Promise<void> {
    cols = Math.max(20, Math.min(500, Math.floor(cols) || 80)); rows = Math.max(5, Math.min(300, Math.floor(rows) || 24));
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols; this.rows = rows;
    await this.command(`resize-window -t ${this.pane} -x ${cols} -y ${rows}`);
  }
  // #endregion

  // #region a viewer joins: what is there now, then everything after it
  async join(v: Viewer): Promise<void> {
    const p = this.pane;
    const flags = "#{alternate_on} #{cursor_x} #{cursor_y} #{cursor_flag} #{keypad_cursor_flag} #{mouse_standard_flag} #{mouse_button_flag} #{mouse_all_flag} #{mouse_sgr_flag} #{history_size}";
    let state: string[] = [], history: Uint8Array[] = [], screen: Uint8Array[] = [], normal: Uint8Array[] = [];
    await new Promise<void>((ok, no) => {
      // One line, so that the shell writes nothing between them. The viewer is added with the last reply:
      // what comes before that is in the copy, what comes after is sent to it.
      this.replies.push((l) => { state = dec.decode(l[0]).split(" "); });
      this.replies.push((l) => { history = l; });
      this.replies.push((l) => { screen = l; });
      this.replies.push((l, failed) => {
        normal = failed ? [] : l;
        const [alt, x, y, cursor, keypad, m1000, m1002, m1003, sgr, past] = state;
        const lines = (a: Uint8Array[]) => a.map((b) => dec.decode(b)).join("\r\n");
        const on = (f: string, mode: string) => (f === "1" ? `\x1b[?${mode}h` : "");
        // A full screen program's screen goes on the second buffer, over what was there before it.
        const before = Number(past) ? lines(history) + "\r\n" : "";
        v.send(enc.encode("\x1bc" + before + (alt === "1" ? `${lines(normal)}\x1b[0m\x1b[?1049h\x1b[H` : "") + lines(screen) + `\x1b[0m\x1b[${Number(y) + 1};${Number(x) + 1}H`
          + (cursor === "0" ? "\x1b[?25l" : "") + on(keypad, "1") + on(m1000, "1000") + on(m1002, "1002") + on(m1003, "1003") + on(sgr, "1006")));
        this.viewers.add(v);
        ok();
      });
      if (this.closed) return no(new Error("The shell ended"));
      const copy = `capture-pane -t ${p} -p -e`;
      this.write(`display-message -p -t ${p} "${flags}" ; ${copy} -S -${REPLAY} -E -1 ; ${copy} ; ${copy} -a -q\n`);
    });
  }
  leave(v: Viewer): void { this.viewers.delete(v); this.usedAt = Date.now(); }
  // #endregion

  // #region for the tools
  /** At its prompt: nothing but the shell itself has the terminal. */
  atPrompt(): boolean {
    if (this.running) return false;
    try {
      const stat = readFileSync(`/proc/${this.pid}/stat`, "utf8"), f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return f[2] === f[5]; // process group == the terminal's foreground group
    } catch { return true; } // no /proc: the probe decides
  }
  get busy(): boolean { return !this.atPrompt(); }
  /** The exit code of the last command a tool ran; null while it runs or before one. */
  get state(): { running: boolean; exit: number | null } { return { running: !!this.current && this.current.exit === undefined && !this.current.ended, exit: this.current?.exit ?? null }; }

  /** The visible screen and `back` lines before it, as text. */
  async screen(back = 0): Promise<string> {
    const lines = await this.command(`capture-pane -t ${this.pane} -p -J${back ? ` -S -${Math.floor(back)}` : ""}`);
    return lines.map((l) => l.trimEnd()).join("\n").replace(/\n+$/, "");
  }

  private async takeLine(): Promise<string | null> {
    return new Promise((ok) => {
      const t = setTimeout(() => { this.probe = null; ok(null); }, 3000);
      this.probe = (line) => { clearTimeout(t); this.probe = null; ok(line); };
      this.input(PROBE);
    });
  }

  /** Types the command where the person sees it and waits for its end, at most `timeoutMs`. */
  async run(command: string, timeoutMs: number): Promise<RunResult> {
    const busy = (): RunResult => ({ state: "busy", output: "", started: false });
    if (this.typing || this.state.running && this.busy) return busy();
    if (this.busy) return busy();
    this.typing = true;
    let run: Run;
    try {
      const saved = await this.takeLine();
      if (saved === null) return busy();
      let finish!: () => void;
      const done = new Promise<void>((ok) => { finish = ok; });
      run = this.current = { capture: new Capture(), started: false, done, finish, saved };
      await this.paste(command);
      this.typing = false; // a start mark from here on is this command's
      this.input("\r");
    } finally { this.typing = false; }
    return this.wait(timeoutMs) as Promise<RunResult>;
  }

  /** The command a tool typed last: its end, or what there is after `timeoutMs`. */
  async wait(timeoutMs: number): Promise<RunResult | null> {
    const run = this.current;
    if (!run) return null;
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([run.done, new Promise<void>((ok) => { t = setTimeout(ok, timeoutMs); })]);
    clearTimeout(t);
    return { state: run.exit !== undefined ? "done" : run.ended ? "ended" : "running", exit: run.exit, output: run.capture.text(), started: run.started };
  }
  // #endregion
}

// Control mode writes control characters and the backslash as \ooo; every other byte as it is.
function unescape(b: Buffer): Buffer {
  let at = b.indexOf(92);
  if (at < 0) return Buffer.from(b);
  const out = Buffer.allocUnsafe(b.length);
  let n = 0, from = 0;
  while (at >= 0) {
    n += b.copy(out, n, from, at);
    out[n++] = ((b[at + 1] - 48) << 6) | ((b[at + 2] - 48) << 3) | (b[at + 3] - 48);
    from = at + 4;
    at = b.indexOf(92, from);
  }
  n += b.copy(out, n, from);
  return out.subarray(0, n);
}
