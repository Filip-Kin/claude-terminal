// Run by agy as a hook: stdin to the app, the answer to stdout (hook-bridge.ts). Exit 1: no answer.
try {
  const r = await fetch(process.argv[2], { method: "POST", headers: { "content-type": "application/json" }, body: await Bun.stdin.text(), signal: AbortSignal.timeout(86_000_000) });
  if (!r.ok) process.exit(1);
  process.stdout.write(await r.text());
} catch { process.exit(1); }
export {};
