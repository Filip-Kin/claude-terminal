// agy keeps the first 49,152 bytes of a message between agents, its header of some 300 included, and drops
// the rest. A longer one is saved whole in the chat's own folder, which agents read with no card, and the
// message says where to read on.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";

const MAX = 48_000, KEEP = 40_000; // bytes; read_file gives 46,080 a call
export const FIELD: Record<string, string> = { send_message: "Message", invoke_subagent: "Prompt" }; // what carries one
const NOTE = /\n\n\[Cut here: \d+ of \d+ bytes\. The whole text is in (\/.*); read on from ByteOffset \d+ before you use it\.\]$/;

function save(dir: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(realpathSync(dir), `${crypto.randomUUID()}.md`);
  writeFileSync(file, text); // the real path: a chat's own dir goes when it closes
  return file;
}
// The text to send instead, or null when it fits.
export function shorten(text: string, dir: string): string | null {
  const all = Buffer.from(text);
  if (all.length <= MAX) return null;
  const line = all.lastIndexOf(10, KEEP), end = line > KEEP / 2 ? line + 1 : KEEP;
  let at = end;
  while ((all[at] & 0xc0) === 0x80) at--; // not inside a character
  return `${all.subarray(0, at).toString()}\n\n[Cut here: ${at} of ${all.length} bytes. The whole text is in ${save(dir, text)}; read on from ByteOffset ${at} before you use it.]`;
}
// A subagent's last words reach its starter as such a message too, with no call to change: a line beside it.
export function longWords(text: string, dir: string): string | null {
  const size = Buffer.byteLength(text);
  return size <= MAX ? null : `The subagent's last response has ${size} bytes and the message about it is cut. The whole text is in ${save(dir, text)}; read it before you use it.`;
}
// The whole of a shortened text.
export function whole(text: string): string {
  const file = NOTE.exec(text)?.[1];
  return file && existsSync(file) ? readFileSync(file, "utf8") : text;
}
