// Markdown links are URLs, but the download route and plug-in viewers take filesystem
// paths. Split before decoding so literal %23 characters remain part of the filename.
export function fileDestination(raw: string, baseDir?: string | null) {
  // A fragment holds no "." and no "/": "notes.C#.md" and "Team.v2#final.pdf" are file names.
  const match = /^(.*\.[A-Za-z0-9]+)(#[^/.]*)$/.exec(raw);
  let path = match ? match[1] : raw;
  try { path = decodeURIComponent(path); } catch { /* a literal percent sign */ }
  if (baseDir && !/^[~/]/.test(path)) path = baseDir.replace(/\/+$/, "") + "/" + path;
  return { path, fragment: match?.[2] || "" };
}
