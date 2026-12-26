// The host half of the Gemini shared plan for guests: the owner's login stays in this server. It hands
// the proxy's container the current access token (about an hour long) and the project, and nothing
// that can make another one.
import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { ProxyCredential, SharedProxy } from "../../plugins";
import { obj, str } from "./acp";
import { AGY_HEADERS, statusOf, tokenFileOf, usage, type AuthDeps } from "./auth";
import { HEADERS, UPSTREAM } from "./shared-proxy";

// agy renews on use once a token is near its end; asked from this far out, at every publish
export const RENEW_BEFORE_MS = 15 * 60_000;
export const BLOCK_HOSTS = ["www.googleapis.com", "oauth2.googleapis.com", "aicode.googleapis.com", "play.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"];

export type HostDeps = { upstream?: string; home?: () => string; renew?: () => Promise<void> };

export function hostSide(auth: AuthDeps, deps: HostDeps = {}): Omit<SharedProxy, "guest"> {
  const upstream = deps.upstream ?? UPSTREAM;
  const home = deps.home ?? (() => process.env.HOME || homedir());
  const read = () => {
    const t = obj(obj(JSON.parse(readFileSync(tokenFileOf(home()), "utf8"))).token);
    return { access: str(t.access_token), expiry: Date.parse(str(t.expiry)) };
  };
  const due = (l: { expiry: number }) => !(l.expiry - Date.now() > RENEW_BEFORE_MS);
  // agy refreshes its own token file when it uses the login: ask it to, never refresh here
  const renew = deps.renew ?? (async () => {
    const env = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
    if (!(await statusOf(auth, home(), env))) auth.log("shared login: agy login --status failed");
    if (due(read())) await usage(null, auth);
  });
  let project = "";
  const projectOf = async (access: string): Promise<string> => {
    if (project) return project;
    const res = await fetch(`${upstream}/v1internal:loadCodeAssist`, { method: "POST", headers: { ...AGY_HEADERS, authorization: `Bearer ${access}`, "content-type": "application/json" }, body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }) });
    if (!res.ok) throw new Error(`loadCodeAssist answered ${res.status}`);
    project = str(obj(await res.json()).cloudaicompanionProject);
    if (!project) throw new Error("loadCodeAssist named no project");
    return project;
  };
  const credential = async (): Promise<ProxyCredential> => {
    let l = read();
    if (due(l)) {
      await renew().catch((e) => auth.log("shared login not renewed:", (e as Error).message));
      l = read();
    }
    if (!l.access || !(l.expiry > Date.now())) throw new Error("shared access token expired and agy did not renew it");
    return { authorization: `Bearer ${l.access}`, expiresAt: l.expiry, facts: { project: await projectOf(l.access) } };
  };
  return {
    module: join(import.meta.dir, "shared-proxy.ts"),
    files: ["models.ts", "icons.ts"],
    credential,
    headers: HEADERS,
    blockHosts: BLOCK_HOSTS,
    engine: auth.bin,
  };
}
