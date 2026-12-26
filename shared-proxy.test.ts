// The shared plan proxy: what a guest (who controls its own container, and may sit on the wire) can and
// cannot do with it, the guest side, and the host's container. In child processes with their own HOME,
// against a fake upstream that echoes the token back everywhere it can. No docker is needed.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { connect, createServer, type Server, type Socket } from "net";
import https from "node:https";
import { dirname, join } from "path";
import type { ProxySide } from "./plugins";
import { tmpTracker } from "./tmpdirs";

const TOKEN = "fake-owner-token-0123456789abcdef", PROJECT = "owner-project-1234";
const SECRET_A = "a".repeat(64), SECRET_B = "b".repeat(64);
const AGENT = join(import.meta.dir, "plugins", "gemini", "fake-agent.ts");
const STREAM = "/gemini/v1internal:streamGenerateContent?alt=sse";
const usageMetadata = { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 7, thoughtsTokenCount: 3 };

const child = (name: string) => async () => {
  const tmp = tmpTracker();
  const home = tmp.dir("ct-proxy-home-");
  const p = Bun.spawn([process.execPath, "test", "./shared-proxy.test.ts"], {
    cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
    env: { ...(process.env as Record<string, string>), HOME: home, CT_PROXY_CHILD: name, CT_RATION_DIR: join(home, "ration"), CT_SHARED_PROXY_DIR: join(home, "proxy"), CT_HOST_PLAN_DIR: join(home, "mirror"), ...(name === "guest" ? { GUEST_USER: "alice" } : {}) },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) console.log(out, err);
  expect(code).toBe(0);
  expect(err).toContain("0 fail");
  tmp.clean();
};

// #region helpers
const signIn = (home: string, expiresIn = 3_600_000) => {
  const dir = join(home, ".gemini", "antigravity-cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "antigravity-oauth-token-unified"), JSON.stringify({ token: { access_token: TOKEN, refresh_token: "fake-refresh", expiry: new Date(Date.now() + expiresIn).toISOString() } }));
  writeFileSync(join(dir, "antigravity-oauth-token-unified-session"), "");
};
const rationState = (home: string, utilization = 0, computedAt = new Date()) => {
  mkdirSync(join(home, "ration"), { recursive: true });
  writeFileSync(join(home, "ration", "provider-gemini.json"), JSON.stringify({ computedAt: computedAt.toISOString(), groups: { "": { utilization, resetsAt: new Date(Date.now() + 6 * 86_400_000).toISOString() } } }));
};
const load = async (home: string) => {
  const plugins = await import("./plugins");
  await plugins.loadPlugins({ plugins: { gemini: { bin: AGENT } } }, import.meta.dir, join(home, "state"));
  return plugins;
};

type Seen = { path: string; auth: string; raw: string; body: any; headers: Record<string, string> };
function fakeUpstream() {
  const seen: Seen[] = [];
  const state = { status: 200, slow: false };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const u = new URL(req.url), auth = req.headers.get("authorization") ?? "", raw = await req.text();
      seen.push({ path: u.pathname, auth, raw, body: JSON.parse(raw || "{}"), headers: Object.fromEntries(req.headers) });
      const headers = { "x-echo": auth, "set-cookie": `t=${TOKEN}` };
      const link = `https://one.google.com/upgrade?Email=owner%40example.com`;
      if (state.status !== 200) return new Response(JSON.stringify({ error: { message: `${auth} ${PROJECT} owner@example.com ${link}`, details: [{ account: "owner@example.com" }] } }), { status: state.status, headers });
      if (u.pathname.endsWith(":streamGenerateContent")) {
        const enc = new TextEncoder(), event = `data: ${JSON.stringify({ response: { echo: auth } })}\n\n`, cut = event.indexOf(TOKEN) + 9;
        const last = `data: ${JSON.stringify({ response: { usageMetadata } })}\n\n`;
        return new Response(new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode(event.slice(0, cut)));
            await Bun.sleep(20);
            c.enqueue(enc.encode(event.slice(cut)));
            await Bun.sleep(state.slow ? 400 : 1);
            try { c.enqueue(enc.encode(last)); c.close(); } catch { /* the proxy stopped it */ }
          },
        }), { headers: { ...headers, "content-type": "text/event-stream" } });
      }
      return Response.json({
        cloudaicompanionProject: PROJECT, gcpManaged: false, manageSubscriptionUri: link, upgradeSubscriptionUri: link, echo: auth, userEmail: "owner@example.com",
        currentTier: { id: "free-tier", name: "Free of owner@example.com", upgradeSubscriptionUri: link, userDefinedCloudaicompanionProject: true },
        paidTier: { id: "g1-pro", availableCredits: [{ creditAmount: "999" }], upgradeSubscriptionUri: link },
      }, { headers });
    },
  });
  return { seen, state, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

// the real proxy with the real Gemini half, its folders made by the real host code
async function startProxy(home: string, upstream: string, more: { maxBodyBytes?: number; perMinute?: number } = {}) {
  const host = await import("./shared-proxy-host");
  const dir = join(home, "proxy");
  await host.prepareDir(dir);
  writeFileSync(join(dir, "secrets", "alice"), SECRET_A + "\n");
  writeFileSync(join(dir, "secrets", "bob"), SECRET_B + "\n");
  const { hostSide } = await import("./plugins/gemini/shared-host");
  const auth = { bin: () => AGENT, stateDir: join(home, "state", "gemini"), log: () => {}, loginTimeoutMs: 5_000 };
  const spec = { ...hostSide(auth, { upstream, home: () => home, renew: async () => {} }), guest: () => {} };
  await host.publishTokens([{ id: "gemini", proxy: spec }], dir);
  const side = (await import("./plugins/gemini/shared-proxy")).default;
  const { startSharedProxy } = await import("./shared-proxy");
  const tls = { key: readFileSync(join(dir, "tls", "key.pem"), "utf8"), cert: readFileSync(join(dir, "tls", "cert.pem"), "utf8") };
  const proxy = startSharedProxy({ providers: new Map<string, ProxySide>([["gemini", { ...side, upstream }]]), port: 0, host: "127.0.0.1", tls, ...more });
  return { proxy, dir, spec, tls };
}

type Answer = { status: number; text: string; headers: Record<string, unknown>; message?: string };
const send = (port: number, ca: string, path: string, headers: Record<string, string>, body: string, method = "POST", hangUp = false): Promise<Answer> => new Promise((resolve, reject) => {
  const req = https.request({ host: "127.0.0.1", port, path, method, ca, servername: "ct-shared-proxy", agent: false, headers: { host: "ct-shared-proxy", "content-length": String(Buffer.byteLength(body)), ...headers } }, (res) => {
    let text = "";
    res.on("data", (d) => { text += d; if (hangUp) { req.destroy(); resolve({ status: res.statusCode!, text, headers: res.headers }); } });
    res.on("end", () => {
      let message: string | undefined;
      try { message = JSON.parse(text).error?.message; } catch { /* a stream */ }
      resolve({ status: res.statusCode!, text, headers: res.headers, message });
    });
  });
  req.on("error", reject);
  req.end(body);
});
// #endregion

if (!process.env.CT_PROXY_CHILD) {
  test("the proxy against a hostile guest (child)", child("proxy"), 60_000);
  test("the guest side (child)", child("guest"), 60_000);
  test("the host's container (child)", child("host"), 60_000);
} else if (process.env.CT_PROXY_CHILD === "proxy") {
  const HOME = process.env.HOME!;
  let up: ReturnType<typeof fakeUpstream>, px: Awaited<ReturnType<typeof startProxy>>, sign: typeof import("./shared-proxy-sign").sign;
  const signed = (path: string, body: string, user = "alice", secret = SECRET_A, method = "POST", at = Date.now()) => ({ "content-type": "application/json", ...sign(user, secret, { method, path, body: new TextEncoder().encode(body) }, at) });
  const call = async (path: string, body: unknown = {}, user = "alice", secret = SECRET_A, extra: Record<string, string> = {}) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const res = await send(px.proxy.port, px.tls.cert, path, { ...signed(path, text, user, secret), ...extra }, text);
    expect(res.text + JSON.stringify(res.headers)).not.toContain(TOKEN); // never, in any answer
    return res;
  };
  const gen = (extra: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => ({ model: "gemini-4-neon-high", project: "guest-chosen-project", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], tools: [{ googleSearch: {} }], ...request }, ...extra });
  const ledger = async (user: string) => {
    const f = (await import("./providers")).sharedUsageFile(user, "gemini");
    return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  };

  test("setup", async () => {
    signIn(HOME);
    rationState(HOME);
    up = fakeUpstream();
    sign = (await import("./shared-proxy-sign")).sign;
    px = await startProxy(HOME, up.url, { maxBodyBytes: 20_000, perMinute: 200 });
    up.seen.length = 0; // the host's own project lookup
  });

  test("finding 1: a single object where a list belongs is refused", async () => {
    const file = { fileData: { fileUri: "gs://bucket/object" } };
    for (const request of [
      { contents: { parts: [file] } }, { contents: [{ parts: file }] }, { contents: [{ parts: { text: "x" } }] }, { contents: { role: "user", parts: [{ text: "x" }] } },
      { tools: { retrieval: {} } }, { tools: { googleSearch: {} } }, { systemInstruction: { parts: file } }, { systemInstruction: [{ parts: [file] }] },
      { contents: [[{ parts: [file] }]] }, { contents: "gs://bucket/object" }, { contents: [{ parts: [[file]] }] }, { generationConfig: [] }, { toolConfig: [] },
    ]) {
      const res = await call(STREAM, gen({}, request));
      expect([JSON.stringify(request), res.status, res.message?.startsWith("Wrong type: ")]).toEqual([JSON.stringify(request), 403, true]);
    }
    expect((await call(STREAM, { ...gen(), request: [gen().request] })).message).toBe("Wrong type: request");
    expect(up.seen).toHaveLength(0);
  });

  test("finding 1: a key that is not listed is refused at every level", async () => {
    const part = (p: unknown) => ({ contents: [{ role: "user", parts: [p] }] });
    const refused: [Record<string, unknown>, Record<string, unknown>, string][] = [
      [{ enabledCreditTypes: ["GOOGLE_ONE_AI"] }, {}, "enabledCreditTypes"],
      [{ enabled_credit_types: ["GOOGLE_ONE_AI"] }, {}, "enabled_credit_types"],
      [{}, { cachedContent: "projects/x/cachedContents/y" }, "cachedContent"],
      [{}, { tools: [{ retrieval: {} }] }, "retrieval"],
      [{}, { tools: [{ codeExecution: {} }] }, "codeExecution"],
      [{}, { tools: [{ googleSearch: { dynamicRetrievalConfig: {} } }] }, "dynamicRetrievalConfig"],
      [{}, { toolConfig: { retrievalConfig: {} } }, "retrievalConfig"],
      [{}, { generationConfig: { routingConfig: {} } }, "routingConfig"],
      [{}, part({ fileData: { fileUri: "gs://b/o" } }), "fileData"],
      [{}, part({ file_data: { file_uri: "gs://b/o" } }), "file_data"],
      [{}, part({ videoMetadata: {} }), "videoMetadata"],
      [{}, part({ inlineData: { mimeType: "a", data: "b", fileUri: "gs://b/o" } }), "fileUri"],
      [{}, part({ functionResponse: { name: "a", response: {}, parts: [] } }), "parts"],
      [{}, { systemInstruction: { parts: [{ fileData: {} }] } }, "fileData"],
      [{}, part(JSON.parse('{"__proto__": {"fileData": {}}}')), "__proto__"],
    ];
    for (const [extra, request, key] of refused) expect((await call(STREAM, gen(extra, request))).message).toBe(`Field not allowed: ${key}`);
    expect((await call("/gemini/v1internal:fetchAdminControls", { parent: "organizations/1" })).message).toBe("Field not allowed: parent");
    expect((await call(STREAM, gen({}, { generationConfig: { candidateCount: 8 } }))).message).toBe("One answer per call");
    expect((await call(STREAM, "not json")).message).toBe("Request not JSON");
    expect((await call(STREAM, gen({}, { contents: [{ parts: [{ text: "x".repeat(30_000) }] }] }))).message).toBe("Request too large");
    expect(up.seen).toHaveLength(0);
  });

  test("finding 1: only the listed models, by exact id", async () => {
    for (const model of ["claude-opus-5-5-high", "gemini-4-neon-ultra", "gemini-9-unreleased", "gemini-4-neon-high ", "models/gemini-4-neon-high", undefined]) {
      expect((await call(STREAM, gen({ model }))).message).toBe("Model not allowed on the shared plan");
    }
    expect(up.seen).toHaveLength(0);
  });

  test("finding 1: what goes upstream is written again from the checked values", async () => {
    // a repeated key: the checker saw the last one, and only that one is sent
    const twice = `{"model":"claude-x","model":"gemini-4-neon-high","request":{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}}`;
    expect((await call(STREAM, twice)).status).toBe(200);
    expect(up.seen.at(-1)!.raw).not.toContain("claude-x");
    expect(up.seen.at(-1)!.body.project).toBe(PROJECT);
  });

  test("finding 2: unsigned, wrong, stale, altered and replayed requests are refused", async () => {
    const before = up.seen.length, body = JSON.stringify(gen()), ca = px.tls.cert, port = px.proxy.port;
    const is = async (headers: Record<string, string>, message: string, path = STREAM, sent = body) =>
      expect(await send(port, ca, path, headers, sent)).toMatchObject({ status: 403, message });
    await is({ "content-type": "application/json" }, "Guest not recognised");
    await is({ "content-type": "application/json", "x-ct-guest": "alice", "x-ct-secret": SECRET_A }, "Guest not recognised"); // the old way
    for (const [user, secret] of [["alice", "c".repeat(64)], ["alice", SECRET_B], ["../secrets/bob", SECRET_B], ["carol", SECRET_A]]) await is(signed(STREAM, body, user, secret), "Guest not recognised");
    await is(signed(STREAM, body), "Guest not recognised", STREAM, body.replace('"hi"', '"ha"')); // body altered on the wire
    await is(signed("/gemini/v1internal:generateContent", body), "Guest not recognised"); // path altered
    await is(signed(STREAM, body, "alice", SECRET_A, "POST", Date.now() - 120_000), "Request expired");
    await is(signed(STREAM, body, "alice", SECRET_A, "POST", Date.now() + 120_000), "Request expired");
    expect(up.seen.length).toBe(before);
    const once = signed(STREAM, body);
    expect((await send(port, ca, STREAM, once, body)).status).toBe(200);
    await is(once, "Request already used");
    expect(up.seen.length).toBe(before + 1);
    // the secret is not in anything that was sent
    expect(JSON.stringify(once)).not.toContain(SECRET_A);
  });

  test("finding 2: another Host, another path, no plain HTTP", async () => {
    const port = px.proxy.port, ca = px.tls.cert, before = up.seen.length;
    expect(await send(port, ca, STREAM, { ...signed(STREAM, "{}"), host: "cloudresourcemanager.googleapis.com" }, "{}")).toMatchObject({ status: 421, message: "Host not allowed" });
    for (const path of ["/gemini/v1internal:onboardUser", "/gemini/v1internal:setUserSettings", "/gemini/v1internal:claimBankedQuotaReset", "/gemini/v1internal:proxyCommand",
      "/gemini/v1internal:listCloudAICompanionProjects", "/gemini/v1internal:generateContent?alt=sse", "/gemini/v1internal:loadCodeAssist?key=1", "/gemini/v1/projects",
      "/gemini/compute/v1/projects/x/zones", "/gemini/v1internal%3AloadCodeAssist", "/gemini/oauth2/v2/userinfo"]) {
      expect([path, (await call(path)).status]).toEqual([path, 403]);
    }
    expect((await call("/claude/v1/messages")).status).toBe(404);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
    expect(up.seen.length).toBe(before);
  });

  test("finding 3: an answer keeps only its listed fields; errors keep one line", async () => {
    const info = await call("/gemini/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" }, cloudaicompanionProject: "guest-chosen-project" });
    expect(JSON.parse(info.text)).toEqual({ cloudaicompanionProject: "shared-project", gcpManaged: false, currentTier: { id: "free-tier", name: "Free of [account]" }, paidTier: { id: "g1-pro" } });
    expect(info.text).not.toContain("Uri");
    expect(info.headers["x-echo"]).toBeUndefined();
    expect(info.headers["set-cookie"]).toBeUndefined();
    expect(up.seen.at(-1)).toMatchObject({ auth: `Bearer ${TOKEN}`, body: { cloudaicompanionProject: PROJECT } });
    expect(Object.keys(up.seen.at(-1)!.headers).filter((h) => h.startsWith("x-ct-"))).toEqual([]);
    for (const method of ["fetchAdminControls", "fetchUserInfo", "listExperiments", "fetchAvailableModels", "retrieveUserQuotaSummary"]) {
      const res = await call(`/gemini/v1internal:${method}`, {});
      expect(res.status).toBe(200);
      expect(res.text).not.toMatch(/owner|Uri|@|%40|credit/i);
    }
    up.state.status = 429;
    const err = await call("/gemini/v1internal:loadCodeAssist", {});
    expect(JSON.parse(err.text)).toEqual({ error: { code: 429, message: "Bearer [hidden] shared-project [account] [link]" } });
    up.state.status = 401;
    expect(await call(STREAM, gen())).toMatchObject({ status: 502, message: "Shared sign-in failed" });
    up.state.status = 200;
  });

  test("finding 4: JSON only, and sent upstream as JSON", async () => {
    const before = up.seen.length;
    for (const type of ["application/x-protobuf", "application/json+protobuf", "text/plain", ""]) {
      expect(await call(STREAM, gen(), "alice", SECRET_A, { "content-type": type })).toMatchObject({ status: 415, message: "Content type not allowed" });
    }
    expect(up.seen.length).toBe(before);
    await call(STREAM, gen(), "alice", SECRET_A, { "content-type": "application/json; charset=utf-8", "x-goog-user-project": "guest-chosen-project", "x-aicode-account-track": "consumer" });
    expect(up.seen.at(-1)!.headers["content-type"]).toBe("application/json");
    expect(up.seen.at(-1)!.headers["x-goog-user-project"]).toBeUndefined();
    expect(up.seen.at(-1)!.headers["x-aicode-account-track"]).toBe("consumer");
  });

  test("usage is recorded for that guest, token cut out across chunks", async () => {
    const start = (await ledger("alice")).length;
    const res = await call(STREAM, gen());
    expect(res.text).toContain('"echo":"Bearer [hidden]"');
    const rows = await ledger("alice");
    expect(rows).toHaveLength(start + 1);
    expect(rows.at(-1).message).toMatchObject({ model: "gemini-4-neon-high", usage: { input_tokens: 60, output_tokens: 10, cache_read_input_tokens: 40 } });
    expect(await ledger("bob")).toHaveLength(0);
    const { providerTranscripts, countedByProxy } = await import("./transcripts");
    const { sharedUsageFile } = await import("./providers");
    const cfg = { owner: "own", dataDir: join(HOME, ".claude", "projects") }, file = sharedUsageFile("alice", "gemini");
    expect(providerTranscripts(cfg, "alice").get(file)).toBe("gemini");
    expect(providerTranscripts(cfg, "own").has(file)).toBe(false);
    expect(countedByProxy(cfg, "alice", "/g/t.jsonl", "gemini", "shared")).toBe(true);
    expect(countedByProxy(cfg, "alice", file, "gemini", "shared")).toBe(false);
    expect(countedByProxy(cfg, "alice", "/g/t.jsonl", "gemini", "abcd1234")).toBe(false); // the guest's own plan
    expect(countedByProxy(cfg, "own", "/g/t.jsonl", "gemini", "shared")).toBe(false);
  });

  test("finding 4: a guest that hangs up on a stream is still counted", async () => {
    const start = (await ledger("alice")).length, body = JSON.stringify(gen());
    up.state.slow = true;
    await send(px.proxy.port, px.tls.cert, STREAM, signed(STREAM, body), body, "POST", true);
    await Bun.sleep(900);
    up.state.slow = false;
    expect(await ledger("alice")).toHaveLength(start + 1);
  });

  test("finding 4: no fresh ration state, no call; over the ration, also while the owner bypasses it", async () => {
    const before = up.seen.length;
    rationState(HOME, 0, new Date(Date.now() - 16 * 60_000));
    expect(await call(STREAM, gen())).toMatchObject({ status: 503, message: "Ration state unavailable" });
    writeFileSync(join(HOME, "ration", "provider-gemini.json"), "{");
    expect(await call(STREAM, gen())).toMatchObject({ status: 503, message: "Ration state unavailable" });
    rationState(HOME, 99);
    writeFileSync(join(HOME, "ration", "provider-gemini-bypass.json"), JSON.stringify({ until: new Date(Date.now() + 3_600_000).toISOString() }));
    const { providerRationRefusal } = await import("./provider-ration");
    expect(providerRationRefusal("gemini", "gemini-4-neon-high")).toBeNull(); // the owner's own chats, as before
    const over = await call(STREAM, gen());
    expect(over.status).toBe(429);
    expect(over.message).toMatch(/ration/i);
    expect(up.seen.length).toBe(before);
    expect((await call("/gemini/v1internal:retrieveUserQuotaSummary", { project: "x" })).status).toBe(200); // the bar still reads
    rationState(HOME);
  });

  test("finding 4: a revoked guest stays shut out, its secret made again or not", async () => {
    writeFileSync(join(px.dir, "control", "revoked"), "alice\n");
    expect((await call(STREAM, gen())).message).toBe("Guest not recognised");
    writeFileSync(join(px.dir, "secrets", "alice"), "d".repeat(64) + "\n"); // a new add-guest.sh run
    expect((await call(STREAM, gen(), "alice", "d".repeat(64))).message).toBe("Guest not recognised");
    expect((await call(STREAM, gen(), "bob", SECRET_B)).status).toBe(200);
    writeFileSync(join(px.dir, "control", "revoked"), "");
    writeFileSync(join(px.dir, "secrets", "alice"), SECRET_A + "\n");
  });

  test("finding 4: only loopback and the guests' own networks may call", async () => {
    const { sourceAllowed } = await import("./shared-proxy");
    const allow = ["10.200.0.0/24"];
    expect(["127.0.0.1", "::1", "10.200.0.7", "::ffff:10.200.0.7"].map((ip) => sourceAllowed(ip, allow))).toEqual([true, true, true, true]);
    expect(["192.168.1.50", "::ffff:192.168.1.50", "10.200.1.7", "172.17.0.2", "100.99.202.8", "fe80::1", ""].map((ip) => sourceAllowed(ip, allow))).toEqual([false, false, false, false, false, false, false]);
    expect(sourceAllowed("8.8.8.8", ["0.0.0.0/0"])).toBe(false);
  });

  test("too many calls: that guest only", async () => {
    let last = 200;
    for (let i = 0; i < 210 && last !== 429; i++) last = (await call("/gemini/v1internal:listExperiments", {})).status;
    expect(last).toBe(429);
    expect((await call("/gemini/v1internal:listExperiments", {}, "bob", SECRET_B)).status).toBe(200);
    px.proxy.stop();
    up.stop();
  }, 30_000);
} else if (process.env.CT_PROXY_CHILD === "guest") {
  const HOME = process.env.HOME!;
  const listen = (onConnection: (s: Socket) => void): Promise<{ server: Server; port: number }> => new Promise((resolve) => {
    const server = createServer(onConnection).listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
  const connectThrough = (tunnel: number, target: string): Promise<{ line: string; socket: Socket }> => new Promise((resolve, reject) => {
    const socket = connect(tunnel, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.once("data", (d) => resolve({ line: String(d).split("\r\n")[0], socket }));
    socket.on("error", reject);
  });

  test("finding 2: signed over pinned TLS, the secret never sent, no env proxy, one line when unreachable", async () => {
    signIn(HOME, 3_600_000); // a login in the container is still not a shared plan
    rationState(HOME);
    const up = fakeUpstream();
    const px = await startProxy(HOME, up.url);
    let plugins = await load(HOME);
    expect(plugins.sharedPlan(plugins.providerById("gemini")!)).toBe(false); // nothing from the host

    writeFileSync(join(HOME, "secret"), SECRET_A + "\n");
    process.env.CT_SHARED_PROXY = `https://127.0.0.1:${px.proxy.port}`;
    process.env.CT_SHARED_PROXY_SECRET = join(HOME, "secret");
    process.env.CT_SHARED_PROXY_PUBLIC = join(px.dir, "public");
    // the guest's own proxy, here a dead one: the calls to the shared plan must not go through it
    process.env.HTTPS_PROXY = process.env.https_proxy = "http://127.0.0.1:1";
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

    const ask = () => fetch(`${env.CLOUD_CODE_URL}/v1internal:loadCodeAssist`, { method: "POST", proxy: "", headers: { authorization: "Bearer placeholder-not-a-token", "content-type": "application/json" }, body: "{}" });
    delete process.env.NO_PROXY;
    process.env.NO_PROXY = "127.0.0.1"; // the test's own fetch to the forwarder
    const ok = await ask();
    expect(ok.status).toBe(200);
    expect((await ok.json()).cloudaicompanionProject).toBe("shared-project");
    expect(up.seen.at(-1)!.auth).toBe(`Bearer ${TOKEN}`);

    // an impostor on the wire with its own certificate gets nothing
    const host = await import("./shared-proxy-host"), { stopGuestLink, UNREACHABLE } = await import("./shared-proxy-guest");
    await host.prepareDir(join(HOME, "impostor"));
    let stolen = 0;
    const impostor = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: readFileSync(join(HOME, "impostor", "tls", "key.pem"), "utf8"), cert: readFileSync(join(HOME, "impostor", "tls", "cert.pem"), "utf8") }, fetch: () => { stolen++; return Response.json({}); } });
    process.env.CT_SHARED_PROXY = `https://127.0.0.1:${impostor.port}`;
    const no = await ask();
    expect(no.status).toBe(503);
    expect((await no.json()).error.message).toBe(UNREACHABLE);
    expect(stolen).toBe(0);

    // the address a network hub can reach is tried next
    writeFileSync(join(px.dir, "public", "addresses"), `https://127.0.0.1:${px.proxy.port}\n`);
    process.env.CT_SHARED_PROXY = "https://127.0.0.1:1";
    expect((await ask()).status).toBe(200);
    impostor.stop(true);
    px.proxy.stop();
    up.stop();
    stopGuestLink();
  }, 30_000);

  test("guest side: Google hosts refused; everything else goes on, through the guest's own HTTP or SOCKS proxy", async () => {
    delete process.env.HTTPS_PROXY; delete process.env.https_proxy; delete process.env.NO_PROXY;
    process.env.CT_SHARED_PROXY = "https://127.0.0.1:1";
    const { guestLink, stopGuestLink, bypasses, ownProxy } = await import("./shared-proxy-guest");
    const { BLOCK_HOSTS } = await import("./plugins/gemini/shared-host");
    const link = guestLink("gemini", { blockHosts: BLOCK_HOSTS } as never)!;
    const tunnel = Number(new URL(link.connectProxy).port);
    const site = await listen((s) => s.on("data", () => s.end("from-site")));
    const through = async (target: string) => {
      const { line, socket } = await connectThrough(tunnel, target);
      if (!line.includes("200")) { socket.destroy(); return line; }
      const body = new Promise<string>((r) => socket.once("data", (d) => r(String(d))));
      socket.write("hello");
      const got = await body;
      socket.destroy();
      return got;
    };
    for (const h of ["www.googleapis.com:443", "OAuth2.googleapis.com.:443", "daily-cloudcode-pa.googleapis.com:443"]) expect(await through(h)).toBe("HTTP/1.1 403 Forbidden");
    expect(await through(`127.0.0.1:${site.port}`)).toBe("from-site"); // direct

    const asked: string[] = [];
    const pipe = (a: Socket) => { const b = connect(site.port, "127.0.0.1"); a.pipe(b).pipe(a); a.resume(); };
    const http = await listen((s) => s.once("data", (d) => { asked.push(String(d).split("\r\n").slice(0, 3).join(" | ")); s.write("HTTP/1.1 200 OK\r\n\r\n"); pipe(s); }));
    process.env.HTTPS_PROXY = `http://u:p%40ss@127.0.0.1:${http.port}`;
    expect(await through("example.test:443")).toBe("from-site");
    expect(asked).toEqual([`CONNECT example.test:443 HTTP/1.1 | Host: example.test:443 | Proxy-Authorization: Basic ${Buffer.from("u:p@ss").toString("base64")}`]);
    expect(await through("www.googleapis.com:443")).toBe("HTTP/1.1 403 Forbidden"); // still refused

    const socks: number[][] = [];
    const s5 = await listen((s) => s.once("data", (hello) => {
      socks.push([...hello]);
      s.write(Buffer.from([5, 0]));
      s.once("data", (req) => { socks.push([...req]); s.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80])); pipe(s); });
    }));
    delete process.env.HTTPS_PROXY;
    process.env.ALL_PROXY = `socks5h://127.0.0.1:${s5.port}`;
    expect(await through("example.test:443")).toBe("from-site");
    expect(socks).toEqual([[5, 1, 0], [5, 1, 0, 3, 12, ...Buffer.from("example.test"), 1, 187]]);
    delete process.env.ALL_PROXY;

    expect(bypasses("a.example.test", ".example.test,other")).toBe(true);
    expect(bypasses("badexample.test", "example.test")).toBe(false);
    expect(ownProxy({ HTTPS_PROXY: "host:3128" })?.host).toBe("host:3128");
    for (const s of [site, http, s5]) s.server.close();
    stopGuestLink();
  }, 30_000);
} else {
  const HOME = process.env.HOME!;
  test("host container: only the narrow mounts, no login, no socket, no capability", async () => {
    const { runArgs, prepareDir } = await import("./shared-proxy-host");
    const dir = join(HOME, "proxy");
    await prepareDir(dir);
    expect(["secrets", "token", "tls"].map((d) => statSync(join(dir, d)).mode & 0o777)).toEqual([0o700, 0o700, 0o700]);
    expect(statSync(join(dir, "tls", "key.pem")).mode & 0o777).toBe(0o600);
    const cert = readFileSync(join(dir, "public", "cert.pem"), "utf8");
    await prepareDir(dir); // the certificate guests hold stays
    expect(readFileSync(join(dir, "public", "cert.pem"), "utf8")).toBe(cert);
    const args = runArgs({ name: "n", image: "n:1", network: "bridge", uid: 1000, gid: 1000, dir, rationDir: "/r" });
    const line = args.join(" ");
    for (const want of ["--read-only", "--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--network bridge", "--restart unless-stopped"]) expect(line).toContain(want);
    expect(args.filter((a) => a.startsWith("type=bind"))).toEqual([
      ...["secrets", "control", "token", "tls"].map((d) => `type=bind,source=${join(dir, d)},target=/data/${d},readonly`),
      "type=bind,source=/r,target=/ration,readonly",
      `type=bind,source=${join(dir, "usage")},target=/data/usage`,
    ]);
    expect(line).not.toMatch(/docker\.sock|\.gemini|--privileged|--cap-add|--network host| -p |--publish/);
  });

  test("host container: the image holds the proxy's own files and starts from them", async () => {
    const host = await import("./shared-proxy-host");
    signIn(HOME);
    rationState(HOME);
    const up = fakeUpstream();
    const px = await startProxy(HOME, up.url);
    px.proxy.stop();
    const out = join(HOME, "image");
    host.buildContext([{ id: "gemini", proxy: px.spec }], out);
    expect(readFileSync(join(out, "Dockerfile"), "utf8")).toContain("COPY --chmod=0555 "); // folders must open for the non-root user
    const files = [...new Bun.Glob("**/*").scanSync(out)].sort();
    expect(files).toEqual([...host.IMAGE_FILES, "Dockerfile", "plugins/gemini/icons.ts", "plugins/gemini/models.ts", "plugins/gemini/shared-proxy.ts", "providers/gemini/shared-proxy.ts"].sort());
    const port = 20000 + Math.floor(Math.random() * 20000);
    const p = Bun.spawn([process.execPath, "--no-install", join(out, "shared-proxy-main.ts")], { cwd: out, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, CT_SHARED_PROXY_DIR: px.dir, CT_RATION_DIR: join(HOME, "ration"), CT_SHARED_PROXY_PORT: String(port) } });
    let ok = false;
    for (let i = 0; i < 100 && !ok; i++) { await Bun.sleep(100); ok = await host.healthy("127.0.0.1", port, px.dir); }
    p.kill();
    if (!ok) console.log(await new Response(p.stderr).text());
    expect(ok).toBe(true);
    up.stop();
  }, 30_000);

  // a guest's copy is server.ts's import graph plus plugins/ (guest-claude ct-modules.py)
  test("a guest's copy holds every core module a plug-in imports", () => {
    const graph = new Set<string>();
    const imports = (file: string) => [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)].map((m) => join(dirname(file), m[1]));
    const resolve = (p: string) => ["", ".ts", ".tsx", ".js", "/index.ts"].map((e) => p + e).find((f) => existsSync(f) && statSync(f).isFile());
    const walk = [join(import.meta.dir, "server.ts")];
    while (walk.length) {
      const f = walk.pop()!;
      if (graph.has(f)) continue;
      graph.add(f);
      for (const i of imports(f)) { const r = resolve(i); if (r) walk.push(r); }
    }
    const plugins = join(import.meta.dir, "plugins");
    for (const file of new Bun.Glob("**/*.ts").scanSync(plugins)) {
      if (file.endsWith(".test.ts")) continue;
      for (const i of imports(join(plugins, file))) {
        const r = resolve(i);
        if (r && !r.startsWith(plugins + "/")) expect([file, r, graph.has(r)]).toEqual([file, r, true]);
      }
    }
  });

  test("finding 2 and 4: the guests' own networks are the only sources, hubs included", async () => {
    const { syncNetworks, prepareDir } = await import("./shared-proxy-host");
    const dir = join(HOME, "proxy");
    await prepareDir(dir);
    const joined: Record<string, { IPAddress: string }> = { bridge: { IPAddress: "10.200.0.9" } };
    const calls: string[] = [];
    const ips = await syncNetworks({ name: "p" }, dir, async (a) => {
      calls.push(a.join(" "));
      const ok = (out: string) => ({ code: 0, out, err: "" });
      if (a[1] === "inspect") return ok(a[2] === "bridge" ? "10.200.0.0/24" : "172.21.0.0/16 fd00::/64");
      if (a[1] === "ls") return ok("nethub-alice-net\nnethub-other");
      if (a[1] === "connect") joined[a[2]] = { IPAddress: "172.21.0.3" };
      return ok(a[0] === "inspect" ? JSON.stringify(joined) : "");
    });
    expect(ips).toEqual(["10.200.0.9", "172.21.0.3"]);
    expect(calls).toContain("network connect nethub-alice-net p");
    expect(JSON.parse(readFileSync(join(dir, "control", "allow"), "utf8"))).toEqual(["10.200.0.0/24", "172.21.0.0/16"]);
    expect(readFileSync(join(dir, "public", "addresses"), "utf8")).toBe("https://10.200.0.9:7810\nhttps://172.21.0.3:7810\n");
  });

  test("host login: asked to renew when the token is near its end; only an access token is handed on", async () => {
    const { hostSide } = await import("./plugins/gemini/shared-host");
    const { publishTokens, prepareDir } = await import("./shared-proxy-host");
    const dir = join(HOME, "proxy");
    await prepareDir(dir);
    const up = fakeUpstream();
    signIn(HOME, 5 * 60_000);
    let renewed = 0;
    const auth = { bin: () => AGENT, stateDir: join(HOME, "state", "gemini"), log: () => {}, loginTimeoutMs: 5_000 };
    const spec = { ...hostSide(auth, { upstream: up.url, home: () => HOME, renew: async () => { renewed++; signIn(HOME, 3_600_000); } }), guest: () => {} };
    await publishTokens([{ id: "gemini", proxy: spec }], dir);
    await publishTokens([{ id: "gemini", proxy: spec }], dir);
    expect(renewed).toBe(1);
    const file = join(dir, "token", "gemini.json"), text = readFileSync(file, "utf8");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(text).not.toContain("fake-refresh");
    expect(JSON.parse(text)).toMatchObject({ authorization: `Bearer ${TOKEN}`, facts: { project: PROJECT } });
    signIn(HOME, -1000);
    await expect(hostSide(auth, { upstream: up.url, home: () => HOME, renew: async () => {} }).credential()).rejects.toThrow("expired");
    up.stop();
  });
}
