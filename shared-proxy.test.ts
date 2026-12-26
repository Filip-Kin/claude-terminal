// The shared plan proxy: what a guest (who controls its own container) can and cannot do with it, and
// the guest side. In child processes with their own HOME, against a fake upstream that echoes the
// token back everywhere it can.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { connect } from "net";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

const TOKEN = "fake-owner-token-0123456789abcdef", PROJECT = "owner-project-1234";
const SECRET_A = "a".repeat(64), SECRET_B = "b".repeat(64);
const AGENT = join(import.meta.dir, "plugins", "gemini", "fake-agent.ts");

const child = (name: string, env: Record<string, string>) => async () => {
  const tmp = tmpTracker();
  const home = tmp.dir("ct-proxy-home-");
  const p = Bun.spawn([process.execPath, "test", "./shared-proxy.test.ts"], {
    cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
    env: { ...(process.env as Record<string, string>), HOME: home, CT_PROXY_CHILD: name, CT_RATION_DIR: join(home, "ration"), CT_SHARED_PROXY_DIR: join(home, "proxy"), CT_HOST_PLAN_DIR: join(home, "mirror"), ...env },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) console.log(out, err);
  expect(code).toBe(0);
  expect(err).toContain("0 fail");
  tmp.clean();
};

const load = async (home: string) => {
  const plugins = await import("./plugins");
  await plugins.loadPlugins({ plugins: { gemini: { bin: AGENT } } }, import.meta.dir, join(home, "state"));
  return plugins;
};

// a request written by hand, so the Host header and the path are exactly what is sent
const raw = (port: number, head: string, body = ""): Promise<string> => new Promise((resolve, reject) => {
  let out = "";
  const s = connect(port, "127.0.0.1", () => s.write(`${head}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`));
  s.on("data", (d) => { out += d; });
  s.on("end", () => resolve(out));
  s.on("error", reject);
});

if (!process.env.CT_PROXY_CHILD) {
  test("host side: allow-list, guest secret, ration, limits, usage, no leak (child)", child("host", {}), 60_000);
  test("guest side: no credential, the host's secret added, Google hosts refused (child)", child("guest", { GUEST_USER: "alice" }), 60_000);
} else if (process.env.CT_PROXY_CHILD === "host") {
  const HOME = process.env.HOME!;
  test("host side", async () => {
    const tokenDir = join(HOME, ".gemini", "antigravity-cli");
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(join(tokenDir, "antigravity-oauth-token-unified"), JSON.stringify({ token: { access_token: TOKEN, refresh_token: "fake-refresh", expiry: new Date(Date.now() + 3_600_000).toISOString() } }));
    writeFileSync(join(tokenDir, "antigravity-oauth-token-unified-session"), "");
    mkdirSync(join(HOME, "proxy", "secrets"), { recursive: true });
    writeFileSync(join(HOME, "proxy", "secrets", "alice"), SECRET_A + "\n");
    writeFileSync(join(HOME, "proxy", "secrets", "bob"), SECRET_B + "\n");

    const seen: { path: string; auth: string; body: any; headers: Record<string, string> }[] = [];
    let status = 200;
    const usageMetadata = { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 7, thoughtsTokenCount: 3 };
    const upstream = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const u = new URL(req.url), auth = req.headers.get("authorization") ?? "", body = JSON.parse((await req.text()) || "{}");
        seen.push({ path: u.pathname, auth, body, headers: Object.fromEntries(req.headers) });
        const headers = { "x-echo": auth, "set-cookie": `t=${TOKEN}` };
        const leak = `${auth} ${PROJECT} owner@example.com`;
        if (status !== 200) return new Response(JSON.stringify({ error: { message: leak } }), { status, headers });
        if (u.pathname.endsWith(":streamGenerateContent")) {
          const event = `data: ${JSON.stringify({ response: { echo: auth, usageMetadata } })}\n\n`, cut = event.indexOf(TOKEN) + 9;
          return new Response(new ReadableStream({ async start(c) { c.enqueue(new TextEncoder().encode(event.slice(0, cut))); await Bun.sleep(20); c.enqueue(new TextEncoder().encode(event.slice(cut))); c.close(); } }), { headers: { ...headers, "content-type": "text/event-stream" } });
        }
        return Response.json({ cloudaicompanionProject: PROJECT, echo: leak, paidTier: { availableCredits: [{ creditAmount: "999" }] } }, { headers });
      },
    });

    const { providerById } = await load(HOME);
    const { hostProxy } = await import("./plugins/gemini/shared-proxy");
    const auth = { bin: () => AGENT, stateDir: join(HOME, "state", "gemini"), log: () => {}, loginTimeoutMs: 5_000 };
    providerById("gemini")!.spec.plans!.sharedProxy = { ...hostProxy(auth, { upstream: `http://127.0.0.1:${upstream.port}` }), guest: () => {} };
    const { startSharedProxy, sourceAllowed } = await import("./shared-proxy");
    const proxy = startSharedProxy({ port: 0, hosts: ["127.0.0.1"], maxBodyBytes: 20_000, perMinute: 60 });
    const port = proxy.ports["127.0.0.1"], base = `http://127.0.0.1:${port}`;
    const who = (user: string, secret: string) => ({ "x-ct-guest": user, "x-ct-secret": secret, "content-type": "application/json", authorization: "Bearer placeholder-not-a-token" });
    const call = async (path: string, body: unknown = {}, headers: Record<string, string> = who("alice", SECRET_A), method = "POST") => {
      const res = await fetch(base + path, { method, headers, ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
      const text = await res.text();
      const all = `${text} ${JSON.stringify([...res.headers])}`;
      expect(all).not.toContain(TOKEN); // never, in any answer
      return { status: res.status, text, headers: res.headers, message: (() => { try { return JSON.parse(text).error?.message as string; } catch { return undefined; } })() };
    };
    const gen = (extra: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => ({ model: "gemini-4-neon-high", project: "guest-chosen-project", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], tools: [{ googleSearch: {} }], ...request }, ...extra });
    const STREAM = "/gemini/v1internal:streamGenerateContent?alt=sse";

    // who is calling
    for (const headers of [{}, who("alice", ""), who("alice", "c".repeat(64)), who("alice", SECRET_B), who("../secrets/bob", SECRET_B), who("carol", SECRET_A)] as Record<string, string>[]) {
      expect(await call(STREAM, gen(), headers)).toMatchObject({ status: 403, message: "Guest not recognised" });
    }
    // another Host header, and a request line that names another origin
    const head = (path: string, host: string) => `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nx-ct-guest: alice\r\nx-ct-secret: ${SECRET_A}`;
    expect(await raw(port, head(STREAM, "cloudresourcemanager.googleapis.com"), "{}")).toStartWith("HTTP/1.1 421");
    expect(await raw(port, head("http://www.googleapis.com/gemini/v1internal:onboardUser", `127.0.0.1:${port}`), "{}")).toStartWith("HTTP/1.1 403");
    expect(seen).toHaveLength(0);

    // only the listed paths
    for (const path of ["/gemini/v1internal:onboardUser", "/gemini/v1internal:setUserSettings", "/gemini/v1internal:claimBankedQuotaReset", "/gemini/v1internal:proxyCommand",
      "/gemini/v1internal:listCloudAICompanionProjects", "/gemini/v1internal:generateContent?alt=sse", "/gemini/v1internal:loadCodeAssist?key=1", "/gemini/v1/projects",
      "/gemini/compute/v1/projects/x/zones", "/gemini/v1internal%3AloadCodeAssist", "/gemini/oauth2/v2/userinfo"]) {
      expect((await call(path)).status).toBe(403);
    }
    expect((await call("/gemini/v1internal:loadCodeAssist", undefined, who("alice", SECRET_A), "GET")).message).toBe("Path not allowed");
    expect((await call("/claude/v1/messages")).status).toBe(404);
    expect(await raw(port, head("/gemini/v1internal:loadCodeAssist/../../v1/projects", `127.0.0.1:${port}`), "{}")).toStartWith("HTTP/1.1 404");
    // only the listed fields, tools, parts and models
    const refused: [unknown, string][] = [
      [gen({ enabledCreditTypes: ["GOOGLE_ONE_AI"] }), "Request field not allowed: enabledCreditTypes"],
      [gen({ enabled_credit_types: ["GOOGLE_ONE_AI"] }), "Request field not allowed: enabled_credit_types"],
      [gen({}, { cachedContent: "projects/x/cachedContents/y" }), "Request field not allowed: cachedContent"],
      [gen({}, { tools: [{ retrieval: {} }] }), "Tool not allowed: retrieval"],
      [gen({}, { contents: [{ parts: [{ fileData: { fileUri: "gs://bucket/x" } }] }] }), "Content not allowed: fileData"],
      [gen({}, { contents: [{ parts: [{ functionResponse: { name: "a", response: {}, parts: [] } }] }] }), "Content not allowed: parts"],
      [gen({}, { generationConfig: { candidateCount: 8 } }), "One answer per call"],
      [gen({ model: "claude-opus-5-5-high" }), "Model not allowed on the shared plan"],
      ["not json", "Request not JSON"],
    ];
    for (const [body, message] of refused) expect((await call(STREAM, body)).message).toBe(message);
    expect((await call("/gemini/v1internal:fetchAdminControls", { parent: "organizations/1" })).message).toBe("Request field not allowed: parent");
    expect((await call(STREAM, gen({}, { contents: [{ parts: [{ text: "x".repeat(30_000) }] }] }))).message).toBe("Request too large");
    expect(seen).toHaveLength(0);

    // control calls: the owner's token and project go out, neither comes back
    const info = await call("/gemini/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" }, cloudaicompanionProject: "guest-chosen-project" });
    expect(info.status).toBe(200);
    expect(JSON.parse(info.text)).toEqual({ cloudaicompanionProject: "shared-project", echo: "Bearer [hidden] shared-project [account]", paidTier: {} });
    expect(info.headers.get("x-echo")).toBeNull();
    expect(info.headers.get("set-cookie")).toBeNull();
    expect(seen.at(-1)).toMatchObject({ auth: `Bearer ${TOKEN}`, body: { cloudaicompanionProject: PROJECT } });
    expect(seen.at(-1)!.headers["x-ct-secret"]).toBeUndefined();

    // inference: streamed, token cut out across chunks, the guest's project replaced, usage recorded
    const stream = await call(STREAM, gen(), { ...who("alice", SECRET_A), "x-goog-user-project": "guest-chosen-project", "x-aicode-account-track": "consumer" });
    expect(stream.status).toBe(200);
    expect(stream.text).toContain('"echo":"Bearer [hidden]"');
    expect(seen.at(-1)!.body.project).toBe(PROJECT);
    expect(seen.at(-1)!.headers["x-goog-user-project"]).toBeUndefined();
    expect(seen.at(-1)!.headers["x-aicode-account-track"]).toBe("consumer");
    const { sharedUsageFile } = await import("./providers");
    const ledger = sharedUsageFile("alice", "gemini");
    const rows = () => readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].message).toMatchObject({ model: "gemini-4-neon-high", usage: { input_tokens: 60, output_tokens: 10, cache_read_input_tokens: 40 } });
    expect(existsSync(sharedUsageFile("bob", "gemini"))).toBe(false);

    // the collectors: the proxy's file is that guest's, its own transcript of a shared call is not counted again
    const { providerTranscripts, countedByProxy } = await import("./transcripts");
    const cfg = { owner: "own", dataDir: join(HOME, ".claude", "projects") };
    expect(providerTranscripts(cfg, "alice").get(ledger)).toBe("gemini");
    expect(providerTranscripts(cfg, "own").has(ledger)).toBe(false);
    expect(countedByProxy(cfg, "alice", "/g/t.jsonl", "gemini", "shared")).toBe(true);
    expect(countedByProxy(cfg, "alice", ledger, "gemini", "shared")).toBe(false);
    expect(countedByProxy(cfg, "alice", "/g/t.jsonl", "gemini", "abcd1234")).toBe(false); // the guest's own plan
    expect(countedByProxy(cfg, "bob", "/g/t.jsonl", "gemini", "shared")).toBe(false);
    expect(countedByProxy(cfg, "own", "/g/t.jsonl", "gemini", "shared")).toBe(false);

    // errors keep their line and lose the account; a 401 is the host's to fix
    status = 429;
    expect((await call(STREAM, gen())).message).toBe("Bearer [hidden] shared-project [account]");
    status = 401;
    expect(await call(STREAM, gen())).toMatchObject({ status: 502, message: "Shared sign-in failed" });
    status = 200;

    // the ration, also while the owner's own bypass runs
    mkdirSync(join(HOME, "ration"), { recursive: true });
    const resetsAt = new Date(Date.now() + 6 * 86_400_000).toISOString();
    writeFileSync(join(HOME, "ration", "provider-gemini.json"), JSON.stringify({ computedAt: new Date().toISOString(), groups: { "": { utilization: 99, resetsAt } } }));
    writeFileSync(join(HOME, "ration", "provider-gemini-bypass.json"), JSON.stringify({ until: new Date(Date.now() + 3_600_000).toISOString() }));
    const { providerRationRefusal } = await import("./provider-ration");
    expect(providerRationRefusal("gemini", "gemini-4-neon-high")).toBeNull(); // the owner's bypass
    const before = seen.length;
    const over = await call(STREAM, gen());
    expect(over.status).toBe(429);
    expect(over.message).toMatch(/ration/i);
    expect(seen.length).toBe(before);
    expect((await call("/gemini/v1internal:retrieveUserQuotaSummary", { project: "x" })).status).toBe(200); // the bar still reads

    // too many calls: that guest only
    let last = 200;
    for (let i = 0; i < 70; i++) last = (await call("/gemini/v1internal:listExperiments", {})).status;
    expect(last).toBe(429);
    expect((await call("/gemini/v1internal:listExperiments", {}, who("bob", SECRET_B))).status).toBe(200);

    // where a call may come from
    expect(["127.0.0.1", "::1", "10.200.0.7", "::ffff:10.200.0.7"].map((ip) => sourceAllowed(ip, ["10.200.0.0/24"]))).toEqual([true, true, true, true]);
    expect(["192.168.1.50", "::ffff:192.168.1.50", "10.200.1.7", "100.99.202.8", "fe80::1", ""].map((ip) => sourceAllowed(ip, ["10.200.0.0/24"]))).toEqual([false, false, false, false, false, false]);
    proxy.stop();
    upstream.stop(true);
  }, 30_000);
} else {
  const HOME = process.env.HOME!;
  test("guest side", async () => {
    const got: { path: string; headers: Record<string, string> }[] = [];
    const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => { got.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: Object.fromEntries(req.headers) }); return new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }); } });
    // nothing from the host: no shared plan, as before
    let plugins = await load(HOME);
    expect(plugins.sharedPlan(plugins.providerById("gemini")!)).toBe(false);

    writeFileSync(join(HOME, "secret"), SECRET_A + "\n");
    process.env.CT_SHARED_PROXY = `http://127.0.0.1:${host.port}`;
    process.env.CT_SHARED_PROXY_SECRET = join(HOME, "secret");
    plugins = await load(HOME);
    const p = plugins.providerById("gemini")!;
    expect(plugins.sharedPlan(p)).toBe(true);
    const env = p.spec.plans!.env!(null);
    expect(env.CLOUD_CODE_URL).toStartWith("http://127.0.0.1:");
    expect(JSON.stringify(env)).not.toContain(SECRET_A);
    expect(p.spec.plans!.env!("/some/own/plan").CLOUD_CODE_URL).toBeUndefined(); // a connected plan goes direct
    expect(p.spec.plans!.env!("/some/own/plan").HTTPS_PROXY).toBeUndefined();
    const login = readFileSync(join(HOME, "state", "gemini", "shared-home", ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"), "utf8");
    expect(JSON.parse(login).token.access_token).toBe("placeholder-not-a-token");
    expect(login).not.toContain(SECRET_A);

    const res = await fetch(`${env.CLOUD_CODE_URL}/v1internal:streamGenerateContent?alt=sse`, { method: "POST", headers: { authorization: "Bearer placeholder-not-a-token" }, body: "{}" });
    expect(await res.text()).toBe("data: {}\n\n");
    expect(got[0].path).toBe("/gemini/v1internal:streamGenerateContent?alt=sse");
    expect(got[0].headers).toMatchObject({ "x-ct-guest": "alice", "x-ct-secret": SECRET_A });
    expect(got[0].headers.authorization).toBeUndefined();

    // the forward proxy: blocked hosts refused, anything else tunnelled
    const tunnel = Number(new URL(env.HTTPS_PROXY).port);
    const ask = (target: string): Promise<string> => new Promise((resolve, reject) => {
      const s = connect(tunnel, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
      s.once("data", (d) => { resolve(String(d).split("\r\n")[0]); s.destroy(); });
      s.on("error", reject);
    });
    for (const h of ["www.googleapis.com:443", "OAuth2.googleapis.com.:443", "daily-cloudcode-pa.googleapis.com:443"]) expect(await ask(h)).toBe("HTTP/1.1 403 Forbidden");
    expect(await ask(`127.0.0.1:${host.port}`)).toBe("HTTP/1.1 200 Connection Established");
    host.stop(true);
    (await import("./shared-proxy-guest")).stopGuestLink();
  }, 30_000);
}
