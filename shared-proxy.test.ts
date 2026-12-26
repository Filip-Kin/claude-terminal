// The shared plan proxy: what a guest (who controls its own container) can and cannot do with it, the
// guest side, and the host's containers. In child processes with their own HOME, against a fake upstream
// that echoes the token and the owner's account everywhere it can. No docker is needed.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, statSync, writeFileSync } from "fs";
import { connect, createServer, type Server, type Socket } from "net";
import http from "node:http";
import { dirname, join } from "path";
import type { ProxySide } from "./plugins";
import { tmpTracker } from "./tmpdirs";

const TOKEN = "fake-owner-token-0123456789abcdef", PROJECT = "owner-project-1234";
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
  const token = { access_token: TOKEN, refresh_token: "fake-refresh", expiry: new Date(Date.now() + expiresIn).toISOString() };
  writeFileSync(join(dir, "antigravity-oauth-token-unified"), JSON.stringify({ token }));
};
const inSixDays = () => new Date(Date.now() + 6 * 86_400_000).toISOString(), inTwoHours = () => new Date(Date.now() + 7_200_000).toISOString();
const rationState = (home: string, weekly: number | null = 0, more: Record<string, unknown> = {}) => {
  mkdirSync(join(home, "ration"), { recursive: true });
  writeFileSync(join(home, "ration", "provider-gemini.json"), JSON.stringify({ computedAt: new Date().toISOString(), groups: { "": { utilization: weekly, resetsAt: inSixDays() } }, fiveHour: { "": { utilization: 0, resetsAt: inTwoHours() } }, ...more }));
};
const load = async (home: string) => {
  const plugins = await import("./plugins");
  await plugins.loadPlugins({ plugins: { gemini: { bin: AGENT } } }, import.meta.dir, join(home, "state"));
  return plugins;
};

type Seen = { path: string; auth: string; raw: string; body: any; headers: Record<string, string> };
const LINK = "https://one.google.com/upgrade?Email=owner%40example.com";
function fakeUpstream() {
  const seen: Seen[] = [];
  const state = { status: 200, slow: false, usage: true, inStreamError: false, tokens: usageMetadata as Record<string, number> };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const u = new URL(req.url), auth = req.headers.get("authorization") ?? "", raw = await req.text();
      seen.push({ path: u.pathname, auth, raw, body: JSON.parse(raw || "{}"), headers: Object.fromEntries(req.headers) });
      const headers = { "x-echo": auth, "set-cookie": `t=${TOKEN}` };
      const account = { userEmail: "owner@example.com", project: PROJECT, billingAccount: "billingAccounts/AAAA-BBBB", echo: auth, upgradeSubscriptionUri: LINK };
      if (state.status !== 200) return new Response(JSON.stringify({ error: { message: `${auth} ${PROJECT} owner@example.com ${LINK}`, details: [account] } }), { status: state.status, headers });
      const answer = { response: { candidates: [{ content: { role: "model", parts: [{ text: `said ${auth}`, ...account }] }, ...account }], ...account, ...(state.usage ? { usageMetadata: state.tokens } : {}) }, traceId: "t", metadata: account, remainingCredits: [{ creditAmount: "999" }] };
      if (u.pathname.endsWith(":streamGenerateContent")) {
        const enc = new TextEncoder();
        const first = `data: ${JSON.stringify({ ...answer, response: { ...answer.response, usageMetadata: undefined } })}\r\n\r\n`, cut = first.indexOf(TOKEN) + 9;
        const last = state.inStreamError ? { error: { code: 429, message: `quota of owner@example.com projects/123456789012 ${LINK} will reset after 3h2m.`, details: [account] } } : answer;
        return new Response(new ReadableStream({
          async start(c) {
            try {
              c.enqueue(enc.encode(first.slice(0, cut)));
              await Bun.sleep(20);
              c.enqueue(enc.encode(first.slice(cut) + `data: not json ${auth}\n\n: comment ${auth}\n\n`));
              await Bun.sleep(state.slow ? 400 : 1);
              c.enqueue(enc.encode(`data: ${JSON.stringify(last)}\n\n`)); c.close();
            } catch { /* the proxy stopped it */ }
          },
        }), { headers: { ...headers, "content-type": "text/event-stream" } });
      }
      if (u.pathname.endsWith(":generateContent")) return Response.json(answer, { headers });
      return Response.json({
        ...account, cloudaicompanionProject: PROJECT, gcpManaged: false, manageSubscriptionUri: LINK,
        currentTier: { id: "free-tier", name: "Free of owner@example.com", upgradeSubscriptionUri: LINK, userDefinedCloudaicompanionProject: true },
        paidTier: { id: "g1-pro", availableCredits: [{ creditAmount: "999" }], upgradeSubscriptionUri: LINK },
      }, { headers });
    },
  });
  return { seen, state, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

// the real sender and a real filter for each guest, their folders made by the real host code
type Limits = { maxBodyBytes?: number; maxBytesAtOnce?: number; perMinute?: number; concurrent?: number; guestPoints?: number };
async function startProxy(home: string, upstream: string, more: Limits = {}) {
  const host = await import("./shared-proxy-host");
  const dir = join(home, "proxy");
  host.prepareDir(dir);
  const { hostSide } = await import("./plugins/gemini/shared-host");
  const auth = { bin: () => AGENT, stateDir: join(home, "state", "gemini"), log: () => {}, loginTimeoutMs: 5_000 };
  const spec = { ...hostSide(auth, { upstream, home: () => home, renew: async () => {} }), guest: () => {} };
  await host.publishTokens([{ id: "gemini", proxy: spec }], dir);
  const side = (await import("./plugins/gemini/shared-proxy")).default;
  const { startSharedProxy } = await import("./shared-proxy"), { startSender } = await import("./shared-proxy-send");
  for (const u of ["alice", "bob"]) for (const sub of ["guests", "send", "usage"]) mkdirSync(join(dir, sub, u), { recursive: true });
  const providers = new Map<string, ProxySide>([["gemini", { ...side, upstream }]]);
  const sender = startSender({ providers, tokenDir: join(dir, "token", "d"), factsDir: join(dir, "facts", "d"), socketsDir: join(dir, "send") });
  const filter = (user: string, limits: Limits = more) => startSharedProxy({ user, providers, socket: join(dir, "guests", user, "api.sock"), sendSocket: join(dir, "send", user, "send.sock"), controlDir: join(dir, "control"), factsDir: join(dir, "facts", "d"), guestPoints: 5, fiveHourStop: 50, ...limits });
  const filters = { alice: filter("alice"), bob: filter("bob") };
  return { dir, spec, filter, filters, stop: () => { sender.stop(); filters.alice.stop(); filters.bob.stop(); } };
}

type Answer = { status: number; text: string; headers: Record<string, unknown>; message?: string };
const send = (socketPath: string, path: string, headers: Record<string, string>, body: string, method = "POST", hangUp = false): Promise<Answer> => new Promise((resolve, reject) => {
  const req = http.request({ socketPath, path, method, agent: false, headers: { host: "x", "content-length": String(Buffer.byteLength(body)), ...headers } }, (res) => {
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
  test("the host's containers (child)", child("host"), 60_000);
} else if (process.env.CT_PROXY_CHILD === "proxy") {
  const HOME = process.env.HOME!;
  let up: ReturnType<typeof fakeUpstream>, px: Awaited<ReturnType<typeof startProxy>>;
  const sock = (user: string) => join(px.dir, "guests", user, "api.sock"), sendSock = (user: string) => join(px.dir, "send", user, "send.sock");
  const call = async (path: string, body: unknown = {}, user = "alice", extra: Record<string, string> = {}, method = "POST") => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const res = await send(sock(user), path, { "content-type": "application/json", ...extra }, text, method);
    expect(res.text + JSON.stringify(res.headers)).not.toContain(TOKEN); // never, in any answer
    expect(res.text).not.toMatch(/owner@example|owner%40|owner-project|billingAccounts|123456789012|one\.google\.com|creditAmount/); // nor the account
    return res;
  };
  const gen = (extra: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => ({ model: "gemini-4-neon-high", project: "guest-chosen-project", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], tools: [{ googleSearch: {} }], ...request }, ...extra });
  const ledger = async (user: string) => {
    const f = (await import("./providers")).sharedUsageFile(user, "gemini");
    return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  };
  const points = async (user: string): Promise<{ done: { t: number; points: number }[]; open: unknown[] }> => JSON.parse(readFileSync((await import("./shared-proxy")).ledgerFile(user, "gemini"), "utf8"));

  test("setup", async () => {
    signIn(HOME);
    rationState(HOME);
    up = fakeUpstream();
    px = await startProxy(HOME, up.url, { maxBodyBytes: 20_000, maxBytesAtOnce: 40_000, perMinute: 400 });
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
      expect((await call(STREAM, gen({ model }))).message).toStartWith("Model not allowed on the shared plan");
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

  test("another path, provider, method or query is refused, by the filter and again by the sender", async () => {
    const before = up.seen.length;
    const paths = ["/gemini/v1internal:onboardUser", "/gemini/v1internal:setUserSettings", "/gemini/v1internal:claimBankedQuotaReset", "/gemini/v1internal:proxyCommand",
      "/gemini/v1internal:listCloudAICompanionProjects", "/gemini/v1internal:generateContent?alt=sse", "/gemini/v1internal:streamGenerateContent", "/gemini/v1internal:loadCodeAssist?key=1", "/gemini/v1/projects",
      "/gemini/compute/v1/projects/x/zones", "/gemini/v1internal%3AloadCodeAssist", "/gemini/oauth2/v2/userinfo", "/gemini//cloudresourcemanager.googleapis.com/v1/projects", "/gemini/@evil.test/x", "/claude/v1/messages", "/constructor/x", "/"];
    for (const path of paths) {
      expect([path, [403, 404].includes((await call(path)).status)]).toEqual([path, true]);
      // a filter that was taken over asks the sender itself
      expect([path, (await send(sendSock("alice"), path, { "content-type": "application/json" }, "{}")).status]).toEqual([path, 403]);
    }
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      expect((await call("/gemini/v1internal:loadCodeAssist", {}, "alice", {}, method)).status).toBe(403);
      expect((await send(sendSock("alice"), "/gemini/v1internal:loadCodeAssist", {}, "{}", method)).status).toBe(403);
    }
    expect(up.seen.length).toBe(before);
    // Host is not read, and picks nothing
    expect((await call("/gemini/v1internal:loadCodeAssist", {}, "alice", { host: "cloudresourcemanager.googleapis.com" })).status).toBe(200);
    expect(up.seen.at(-1)!.headers.host).toBe(new URL(up.url).host);
  });

  test("a taken-over filter does not get the token from the sender's answers", async () => {
    const res = await send(sendSock("alice"), STREAM, { "content-type": "application/json" }, JSON.stringify(gen()));
    expect(res.status).toBe(200);
    expect(res.text).toContain("Bearer [hidden]");
    expect(res.text + JSON.stringify(res.headers)).not.toContain(TOKEN);
    // nor what the filter would have refused
    const before = up.seen.length, bad = { fileData: { fileUri: "gs://b/o" } };
    for (const body of [gen({}, { contents: [{ role: "user", parts: [bad] }] }), gen({ enabledCreditTypes: ["GOOGLE_ONE_AI"] }), gen({ model: "claude-x" }), `[${"{},".repeat(400_000)}{}]`]) {
      expect((await send(sendSock("alice"), STREAM, { "content-type": "application/json" }, typeof body === "string" ? body : JSON.stringify(body))).status).toBeGreaterThanOrEqual(400);
    }
    expect(up.seen.length).toBe(before);
  });

  test("an answer keeps only its listed fields; errors keep one line", async () => {
    const info = await call("/gemini/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" }, cloudaicompanionProject: "guest-chosen-project" });
    expect(JSON.parse(info.text)).toEqual({ cloudaicompanionProject: "shared-project", gcpManaged: false, currentTier: { id: "free-tier", name: "Free of [account]" }, paidTier: { id: "g1-pro" } });
    expect(info.headers["x-echo"]).toBeUndefined();
    expect(info.headers["set-cookie"]).toBeUndefined();
    expect(up.seen.at(-1)).toMatchObject({ auth: `Bearer ${TOKEN}`, body: { cloudaicompanionProject: PROJECT } });
    for (const method of ["fetchAdminControls", "fetchUserInfo", "listExperiments", "fetchAvailableModels", "retrieveUserQuotaSummary"]) expect((await call(`/gemini/v1internal:${method}`)).status).toBe(200);
    up.state.status = 429;
    expect(JSON.parse((await call("/gemini/v1internal:loadCodeAssist")).text)).toEqual({ error: { code: 429, message: "Gemini is busy or its quota is used up" } });
    expect((await call(STREAM, gen())).status).toBe(429);
    up.state.status = 401;
    expect(await call(STREAM, gen())).toMatchObject({ status: 502, message: "Shared sign-in failed" });
    up.state.status = 302;
    expect((await call(STREAM, gen())).status).toBe(502);
    up.state.status = 200;
  });

  test("a model's answer keeps only what a model says, streamed and whole", async () => {
    const res = await call(STREAM, gen());
    const events = res.text.trim().split("\n\n").map((e) => JSON.parse(e.replace(/^data: /, "")));
    const candidates = [{ content: { role: "model", parts: [{ text: "said Bearer [hidden]" }] } }]; // cut out across two chunks
    expect(events).toEqual([{ response: { candidates }, traceId: "t" }, { response: { candidates, usageMetadata }, traceId: "t" }]);
    expect(JSON.parse((await call("/gemini/v1internal:generateContent", gen())).text)).toEqual({ response: { candidates, usageMetadata }, traceId: "t" });
    up.state.inStreamError = true;
    expect((await call(STREAM, gen())).text).toContain('data: {"error":{"code":429,"message":"You have exhausted your capacity on this model. Your quota will reset after 3h2m."}}');
    up.state.inStreamError = false;
  });

  test("JSON only, listed headers only", async () => {
    const before = up.seen.length;
    for (const type of ["application/x-protobuf", "application/json+protobuf", "text/plain", ""]) expect(await call(STREAM, gen(), "alice", { "content-type": type })).toMatchObject({ status: 415, message: "Content type not allowed" });
    expect(up.seen.length).toBe(before);
    await call(STREAM, gen(), "alice", { "content-type": "application/json; charset=utf-8", authorization: "Bearer guest", cookie: "a=b", "x-goog-user-project": "guest-chosen-project", "x-aicode-account-track": "consumer" });
    const h = up.seen.at(-1)!.headers;
    expect([h["content-type"], h["x-goog-user-project"], h.cookie, h.authorization, h["x-aicode-account-track"]]).toEqual(["application/json", undefined, undefined, `Bearer ${TOKEN}`, "consumer"]);
  });

  test("usage is recorded for that guest, and the guest's plan mirror cannot re-label it", async () => {
    const start = (await ledger("alice")).length;
    await call(STREAM, gen());
    const rows = await ledger("alice");
    expect(rows).toHaveLength(start + 1);
    expect(rows.at(-1).message).toMatchObject({ model: "gemini-4-neon-high", usage: { input_tokens: 60, output_tokens: 10, cache_read_input_tokens: 40 } });
    expect(await ledger("bob")).toHaveLength(0);
    const { providerTranscripts, countedByProxy, accountRouter, planRouter } = await import("./transcripts");
    const { sharedUsageFile } = await import("./providers");
    const cfg = { owner: "own", dataDir: join(HOME, ".claude", "projects") }, file = sharedUsageFile("alice", "gemini");
    expect(providerTranscripts(cfg, "alice").get(file)).toBe("gemini");
    expect(providerTranscripts(cfg, "own").has(file)).toBe(false);
    expect(countedByProxy(cfg, "alice", "/g/t.jsonl", "gemini", "shared")).toBe(true);
    expect(countedByProxy(cfg, "alice", file, "gemini", "shared")).toBe(false);
    expect(countedByProxy(cfg, "alice", "/g/t.jsonl", "gemini", "abcd1234")).toBe(false); // the guest's own plan
    expect(countedByProxy(cfg, "own", "/g/t.jsonl", "gemini", "shared")).toBe(false);
    // the guest writes /plan/plan.json itself: "everything I do runs on my own plan"
    mkdirSync(join(HOME, "mirror", "alice"), { recursive: true });
    writeFileSync(join(HOME, "mirror", "alice", "plan.json"), JSON.stringify({ plan: "zz", plans: [], periods: [{ since: 0, plan: "zz" }], sessions: {}, retired: [] }));
    const db = { query: () => ({ all: () => [], get: () => null, run: () => {} }) } as never, at = new Date().toISOString();
    expect(accountRouter(cfg, db, join(HOME, "mirror"))("alice", "/g/other.jsonl", at, undefined, "gemini")).toBe("alice_work"); // the mirror does work elsewhere
    expect(accountRouter(cfg, db, join(HOME, "mirror"))("alice", file, at, undefined, "gemini")).toBe("alice");
    expect(planRouter(cfg, db, join(HOME, "mirror"))("alice", file, at, undefined, "gemini")).toBe("shared");
  });

  test("a guest that hangs up on a stream is still counted, also when no count came", async () => {
    const start = (await ledger("alice")).length, body = JSON.stringify(gen()), had = (await points("alice")).done.length;
    up.state.slow = true;
    await send(sock("alice"), STREAM, { "content-type": "application/json" }, body, "POST", true);
    await Bun.sleep(900);
    expect(await ledger("alice")).toHaveLength(start + 1);
    up.state.usage = false;
    await send(sock("alice"), STREAM, { "content-type": "application/json" }, body, "POST", true);
    await Bun.sleep(900);
    Object.assign(up.state, { slow: false, usage: true });
    const now = await points("alice");
    expect([now.done.length, now.open.length]).toEqual([had + 2, 0]);
    // each is booked at no less than was set aside for it, whatever count had come
    for (const d of now.done.slice(-2)) expect(d.points).toBeGreaterThan(1);
    Object.assign(up.state, { slow: true, tokens: { promptTokenCount: 10 } }); // a first count with no output in it, and the guest is gone
    await send(sock("alice"), STREAM, { "content-type": "application/json" }, body, "POST", true);
    await Bun.sleep(900);
    up.state.slow = false;
    expect((await points("alice")).done.at(-1)!.points).toBeGreaterThan(1);
    await call(STREAM, gen()); // to its end, with a count that leaves the output out: what was written counts
    expect((await ledger("alice")).at(-1).message.usage.output_tokens).toBe(10);
    up.state.tokens = usageMetadata;
    writeFileSync((await import("./shared-proxy")).ledgerFile("alice", "gemini"), JSON.stringify({ done: [], open: [] }));
    px.filters.alice.stop();
    px.filters.alice = px.filter("alice");
  });

  test("the ration: no fresh state, no call; the weekly line and the 5-hour line hold, also while the owner bypasses", async () => {
    const before = up.seen.length, closed = { status: 503, message: "Ration state unavailable" };
    for (const more of [{ computedAt: new Date(Date.now() - 16 * 60_000).toISOString() }, { computedAt: new Date(Date.now() + 3_600_000).toISOString() }, { computedAt: "x" }, { groups: {} }, { fiveHour: undefined }, { fiveHour: { "": { utilization: null, resetsAt: null } } }]) {
      rationState(HOME, 0, more);
      expect(await call(STREAM, gen())).toMatchObject(closed);
    }
    rationState(HOME, null);
    expect(await call(STREAM, gen())).toMatchObject(closed);
    writeFileSync(join(HOME, "ration", "provider-gemini.json"), "{");
    expect(await call(STREAM, gen())).toMatchObject(closed);
    rationState(HOME, 99);
    writeFileSync(join(HOME, "ration", "provider-gemini-bypass.json"), JSON.stringify({ until: new Date(Date.now() + 3_600_000).toISOString() }));
    await load(HOME);
    const { providerRationRefusal } = await import("./provider-ration");
    expect(providerRationRefusal("gemini", "gemini-4-neon-high")).toBeNull(); // the owner's own chats, as before
    const over = await call(STREAM, gen());
    expect(over.status).toBe(429);
    expect(over.message).toMatch(/ration/i);
    rationState(HOME, 0, { fiveHour: { "": { utilization: 50, resetsAt: inTwoHours() } } });
    for (const path of [STREAM, "/gemini/v1internal:generateContent"]) {
      const five = await call(path, gen());
      expect([five.status, five.message]).toEqual([429, expect.stringMatching(/^5-hour limit held back for guests · next at \d\d:\d\d$/)]);
    }
    expect(up.seen.length).toBe(before);
    rationState(HOME, 0, { fiveHour: { "": { utilization: 90, resetsAt: new Date(Date.now() - 1000).toISOString() } } }); // that window is over
    expect((await call(STREAM, gen())).status).toBe(200);
    expect((await call("/gemini/v1internal:retrieveUserQuotaSummary", { project: "x" })).status).toBe(200); // the bar still reads
    rationState(HOME);
  }, 30_000);

  test("a guest's own limit: that guest only, kept over a restart, an unfinished call included", async () => {
    up.state.tokens = { promptTokenCount: 500_000, candidatesTokenCount: 0 }; // $2 at Carbon's rate: over 6 points
    expect((await call(STREAM, gen())).status).toBe(200);
    up.state.tokens = usageMetadata;
    const before = up.seen.length;
    const full = async (user: string) => { const r = await call(STREAM, gen(), user); return [r.status, r.message ?? ""]; };
    expect(await full("alice")).toEqual([429, expect.stringMatching(/^Guest limit reached · next at \d\d:\d\d$/)]);
    expect(up.seen.length).toBe(before);
    expect((await full("bob"))[0]).toBe(200);
    px.filters.alice.stop();
    px.filters.alice = px.filter("alice");
    expect((await full("alice"))[0]).toBe(429);
    // killed in the middle of a call: the estimate stays booked
    const { Ledger, ledgerFile } = await import("./shared-proxy");
    const file = ledgerFile("carol", "gemini"), first = new Ledger(file);
    const usage = { input: 9, output: 1, cacheRead: 0 }, lost: unknown[] = [];
    first.begin(3, "m", usage);
    expect(new Ledger(file, (model, u) => lost.push([model, u])).used()).toBe(3);
    expect(lost).toEqual([["m", usage]]); // and it gets its usage row
    expect(new Ledger(file).used(Date.now() + 86_400_001)).toBe(0); // a day later
    // calls that run at the same time count against each other
    const two = new Ledger(ledgerFile("dave", "gemini")), id = two.begin(4, "m", usage);
    expect([two.used(), two.settled()]).toEqual([4, 0]);
    two.raise(id, 6, usage);
    expect(two.used()).toBe(6);
    two.settle(id, 0);
    expect(two.used()).toBe(0);
    writeFileSync(ledgerFile("alice", "gemini"), JSON.stringify({ done: [], open: [] }));
    px.filters.alice.stop();
    px.filters.alice = px.filter("alice");
  });

  test("many calls at once stay near the limit, and a running answer is stopped", async () => {
    up.state.tokens = { promptTokenCount: 10, candidatesTokenCount: 65_536 };
    const before = up.seen.length;
    const all = await Promise.all(Array.from({ length: 8 }, () => call(STREAM, gen())));
    expect(all.filter((r) => r.message === "Too many requests at once").length).toBeGreaterThanOrEqual(3);
    expect(up.seen.length - before).toBeLessThanOrEqual(5);
    expect(up.seen.at(-1)!.body.request.generationConfig.maxOutputTokens).toBe(65_536);
    up.state.tokens = usageMetadata;
    writeFileSync((await import("./shared-proxy")).ledgerFile("alice", "gemini"), JSON.stringify({ done: [], open: [] }));
    px.filters.alice.stop();
    px.filters.alice = px.filter("alice");
    await call(STREAM, gen({}, { generationConfig: { maxOutputTokens: 9e9 } }));
    expect(up.seen.at(-1)!.body.request.generationConfig.maxOutputTokens).toBe(65_536);
    await call("/gemini/v1internal:generateContent", gen());
    expect(up.seen.at(-1)!.body.request.generationConfig.maxOutputTokens).toBe(16_000);
    // a file is not counted at its size
    const { admit } = await import("./plugins/gemini/shared-proxy");
    const of = (part: unknown) => (admit({ method: "POST", path: "/v1internal:generateContent", query: "", body: new TextEncoder().encode(JSON.stringify(gen({}, { contents: [{ role: "user", parts: [part] }] }))) }, { project: "p" }) as { input: number }).input;
    expect(of({ inlineData: { mimeType: "image/png", data: "A".repeat(1_400_000) } })).toBeLessThan(6000);
    expect(of({ text: "A".repeat(1_400_000) })).toBeGreaterThan(350_000);
    expect(of({ inlineData: { mimeType: "text/plain", data: "A".repeat(1_400_000) } })).toBeGreaterThan(250_000);
  });

  test("a request that is small but huge once parsed is refused before it is parsed", async () => {
    const { tooManyValues } = await import("./shared-proxy-schema");
    const big = new TextEncoder().encode(`[${"{},".repeat(400_000)}{}]`);
    expect(tooManyValues(big, 300_000)).toBe(true);
    expect(tooManyValues(new TextEncoder().encode(JSON.stringify({ t: '{[,\\"'.repeat(400_000) })), 300_000)).toBe(false);
    const roomy = px.filter("bob", { maxBodyBytes: 16 << 20, maxBytesAtOnce: 32 << 20 });
    for (const path of ["loadCodeAssist", "streamGenerateContent?alt=sse"]) expect((await call(`/gemini/v1internal:${path}`, new TextDecoder().decode(big), "bob")).message).toMatch(/^Request too (large|complex)$/);
    roomy.stop();
    px.filters.bob = px.filter("bob");
  });

  test("a shut-out guest is refused at the next call, the other guest is not", async () => {
    writeFileSync(join(px.dir, "control", "revoked"), "# by hand\nalice\r\n");
    expect(await call(STREAM, gen())).toMatchObject({ status: 403, message: "Guest not allowed" });
    expect((await call(STREAM, gen(), "bob")).status).toBe(200);
    rmSync(join(px.dir, "control", "revoked"));
    mkdirSync(join(px.dir, "control", "revoked")); // there, but not readable
    expect((await call(STREAM, gen(), "bob")).status).toBe(403);
    rmdirSync(join(px.dir, "control", "revoked"));
    expect((await call(STREAM, gen())).status).toBe(200);
  });

  test("size: known before it is read, and held to a sum", async () => {
    const raw = (text: string, ms = 1500) => new Promise<string>((resolve) => {
      let out = "";
      const s = connect({ path: sock("alice") }, () => s.write(text));
      s.on("data", (d) => { out += d; });
      s.on("close", () => resolve(out));
      s.on("error", () => resolve(out));
      setTimeout(() => { s.destroy(); resolve(out); }, ms);
    });
    const head = `POST ${STREAM} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n`, before = up.seen.length;
    expect(await raw(`${head}transfer-encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n`)).toContain(" 411 ");
    expect(await raw(`${head}content-length: 999999999\r\n\r\n{}`)).toContain(" 413 ");
    // two requests that never send their bodies hold the sum; the third is turned away; then they end
    const holding = [raw(`${head}content-length: 19000\r\n\r\n{`), raw(`${head}content-length: 19000\r\n\r\n{`)];
    await Bun.sleep(200);
    expect(await call(STREAM, gen({}, { sessionId: "x".repeat(5000) }))).toMatchObject({ status: 429, message: "Too many requests at once" });
    expect((await call(STREAM, gen(), "bob")).status).toBe(200);
    await Promise.all(holding);
    await Bun.sleep(100);
    expect((await call(STREAM, gen())).status).toBe(200);
    expect(up.seen.length).toBe(before + 2);
  });

  test("too many calls: that guest only", async () => {
    let last = 200;
    for (let i = 0; i < 420 && last !== 429; i++) last = (await call("/gemini/v1internal:listExperiments")).status;
    expect(last).toBe(429);
    expect((await call("/gemini/v1internal:listExperiments", {}, "bob")).status).toBe(200);
    px.stop();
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

  test("the shared plan runs through the socket, not the guest's own proxy; one line when it is not there", async () => {
    signIn(HOME); // a login in the container is still not a shared plan
    rationState(HOME);
    const up = fakeUpstream(), px = await startProxy(HOME, up.url);
    process.env.CT_SHARED_PROXY_SOCKETS = join(HOME, "nothing");
    let plugins = await load(HOME);
    expect(plugins.sharedPlan(plugins.providerById("gemini")!)).toBe(false); // nothing from the host
    process.env.CT_SHARED_PROXY_SOCKETS = join(px.dir, "guests", "alice");
    // the guest's own proxy, here a dead one: the calls to the shared plan must not go through it
    process.env.HTTPS_PROXY = process.env.https_proxy = process.env.HTTP_PROXY = process.env.http_proxy = "http://127.0.0.1:1";
    process.env.NO_PROXY = "127.0.0.1"; // the test's own fetch to the forwarder
    plugins = await load(HOME);
    const p = plugins.providerById("gemini")!;
    expect(plugins.sharedPlan(p)).toBe(true);
    const env = p.spec.plans!.env!(null);
    expect(env.CLOUD_CODE_URL).toStartWith("http://127.0.0.1:");
    expect(p.spec.plans!.env!("/some/own/plan").CLOUD_CODE_URL).toBeUndefined(); // a connected plan goes direct
    expect(p.spec.plans!.env!("/some/own/plan").HTTPS_PROXY).toBeUndefined();
    const login = readFileSync(join(HOME, "state", "gemini", "shared-home", ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"), "utf8");
    expect(JSON.parse(login).token.access_token).toBe("placeholder-not-a-token");
    const ask = () => fetch(`${env.CLOUD_CODE_URL}/v1internal:loadCodeAssist`, { method: "POST", headers: { authorization: "Bearer placeholder-not-a-token", "content-type": "application/json" }, body: "{}" });
    const ok = await ask();
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { cloudaicompanionProject: string }).cloudaicompanionProject).toBe("shared-project");
    expect(up.seen.at(-1)!.auth).toBe(`Bearer ${TOKEN}`);
    const { stopGuestLink, UNREACHABLE } = await import("./shared-proxy-guest");
    process.env.CT_SHARED_PROXY_SOCKETS = join(HOME, "nothing");
    const no = await ask();
    expect([no.status, ((await no.json()) as { error: { message: string } }).error.message]).toEqual([503, UNREACHABLE]);
    px.stop();
    up.stop();
    stopGuestLink();
    for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) delete process.env[k];
  }, 30_000);

  test("guest side: Google hosts refused to the engine; everything else goes on, through the guest's own HTTP or SOCKS proxy", async () => {
    delete process.env.HTTPS_PROXY; delete process.env.https_proxy; delete process.env.NO_PROXY;
    process.env.CT_SHARED_PROXY_SOCKETS = HOME;
    const { guestLink, stopGuestLink, bypasses, ownProxy } = await import("./shared-proxy-guest");
    const { BLOCK_HOSTS } = await import("./plugins/gemini/shared-host");
    const link = guestLink("gemini", { blockHosts: BLOCK_HOSTS, engine: () => process.execPath } as never)!; // this process plays the engine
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

  test("guest side: a command in the chat reaches the hosts the engine may not", async () => {
    process.env.CT_SHARED_PROXY_SOCKETS = HOME;
    const { guestLink, stopGuestLink } = await import("./shared-proxy-guest");
    const site = await listen((s) => s.on("data", () => s.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok")));
    const link = guestLink("gemini", { blockHosts: ["127.0.0.1", "localhost"], engine: () => process.execPath } as never)!;
    const own = await connectThrough(Number(new URL(link.connectProxy).port), `127.0.0.1:${site.port}`);
    expect(own.line).toBe("HTTP/1.1 403 Forbidden");
    const curl = Bun.spawn(["curl", "-s", "--noproxy", "", "-p", "-x", link.connectProxy, `http://127.0.0.1:${site.port}/`], { stdout: "pipe" });
    expect(await new Response(curl.stdout).text()).toBe("ok");
    site.server.close();
    stopGuestLink();
  }, 30_000);
} else {
  const HOME = process.env.HOME!;
  test("containers: the filter has no network and no token; the sender has no guest folder", async () => {
    const { filterArgs, senderArgs, prepareDir } = await import("./shared-proxy-host");
    const dir = join(HOME, "proxy");
    prepareDir(dir);
    expect(["send", "token", "facts", "usage"].map((d) => statSync(join(dir, d)).mode & 0o777)).toEqual([0o700, 0o700, 0o700, 0o700]);
    const spec = { name: "n", image: "n:1", dir, rationDir: "/r", guestPoints: 5, fiveHourStop: 50 };
    const filter = filterArgs(spec, "alice"), sender = senderArgs(spec), mounts = (a: string[]) => a.filter((x) => x.startsWith("type=bind"));
    for (const args of [filter, sender]) {
      const line = args.join(" ");
      for (const want of ["--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--restart unless-stopped"]) expect(line).toContain(want);
      expect(line).not.toMatch(/docker\.sock|\.gemini|--privileged|--cap-add|--network host| -p |--publish|UPSTREAM/);
    }
    expect(filter.join(" ")).toContain("--user 64101:64101");
    expect(sender.join(" ")).toContain("--user 64100:64100"); // users with nothing on the box
    expect(filter.join(" ")).toContain("--network none");
    expect(mounts(filter)).toEqual([
      `type=bind,source=${dir}/guests/alice,target=/data/guest`, `type=bind,source=${dir}/send/d/alice,target=/data/send,readonly`,
      `type=bind,source=${dir}/control,target=/data/control,readonly`, `type=bind,source=${dir}/facts/d,target=/data/facts,readonly`, "type=bind,source=/r,target=/ration,readonly",
      `type=bind,source=${dir}/usage/alice,target=/data/usage/alice`,
    ]);
    expect(sender.join(" ")).toContain("--network n-net");
    expect(mounts(sender)).toEqual([`type=bind,source=${dir}/token/d,target=/data/token,readonly`, `type=bind,source=${dir}/facts/d,target=/data/facts,readonly`, `type=bind,source=${dir}/send/d,target=/data/send`]);
  });

  test("containers: one per guest, replaced on a change, removed when shut out or turned off", async () => {
    const { reconcile, removeAll, prepareDir } = await import("./shared-proxy-host");
    const dir = join(HOME, "proxy");
    prepareDir(dir);
    for (const u of ["alice", "bob", "..bad"]) mkdirSync(join(dir, "guests", u), { recursive: true });
    const running = new Map<string, string>([["p-gone", "old"]]);
    const docker = async (a: string[]) => {
      if (a[0] === "ps") return { code: 0, out: [...running].map(([n, s]) => `${n}\t${s}\trunning`).join("\n"), err: "" };
      if (a[0] === "rm") running.delete(a[2]);
      if (a[0] === "run") running.set(a[a.indexOf("--name") + 1], a[a.indexOf("--label") + 1].slice("ct.spec=".length));
      return { code: 0, out: "", err: "" };
    };
    expect(await reconcile("p:1", { name: "p" }, dir, docker)).toEqual(["p", "p-alice", "p-bob"]);
    expect([...running.keys()]).toEqual(["p", "p-alice", "p-bob"]);
    expect(await reconcile("p:1", { name: "p" }, dir, docker)).toEqual([]);
    expect(await reconcile("p:1", { name: "p", guestPoints: 2 }, dir, docker)).toEqual(["p-alice", "p-bob"]);
    writeFileSync(join(dir, "control", "revoked"), "alice\n");
    await reconcile("p:1", { name: "p", guestPoints: 2 }, dir, docker);
    expect([...running.keys()]).toEqual(["p", "p-bob"]);
    await removeAll({ name: "p" }, docker);
    expect(running.size).toBe(0);
  });

  test("containers: the image holds the proxy's own files and both halves start from them", async () => {
    const host = await import("./shared-proxy-host");
    signIn(HOME);
    rationState(HOME);
    const up = fakeUpstream(), px = await startProxy(HOME, up.url);
    px.stop();
    const out = join(HOME, "image");
    host.buildContext([{ id: "gemini", proxy: px.spec }], out);
    expect(readFileSync(join(out, "Dockerfile"), "utf8")).toContain("COPY --chmod=0555 "); // folders must open for the non-root user
    const files = [...new Bun.Glob("**/*").scanSync(out)].sort();
    expect(files).toEqual([...host.IMAGE_FILES, "Dockerfile", "plugins/gemini/icons.ts", "plugins/gemini/models.ts", "plugins/gemini/shared-proxy.ts", "providers/gemini/shared-proxy.ts"].sort());
    const root = join(HOME, "data"), start = (env: Record<string, string>) => Bun.spawn([process.execPath, "--no-install", join(out, "shared-proxy-main.ts")], { cwd: out, stdout: "ignore", stderr: "inherit", env: { PATH: process.env.PATH!, CT_RATION_DIR: join(HOME, "ration"), ...env } });
    for (const d of ["guest", "send/alice", "control", "facts", "token", "usage/alice", "usage/bob"]) mkdirSync(join(root, d), { recursive: true });
    const sender = start({ CT_SHARED_PROXY_DIR: root });
    const filter = start({ CT_SHARED_PROXY_DIR: root, CT_SHARED_PROXY_USER: "alice", CT_GUEST_POINTS: "5", CT_FIVE_HOUR_STOP: "50" });
    const up2 = async (s: string) => { for (let i = 0; i < 100; i++) { if (await host.healthy(join(root, s))) return true; await Bun.sleep(100); } return false; };
    expect(await Promise.all([up2("guest/api.sock"), up2("send/alice/send.sock")])).toEqual([true, true]);
    sender.kill(); filter.kill();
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

  test("host login: asked to renew when the token is near its end; only an access token is handed on", async () => {
    const { hostSide } = await import("./plugins/gemini/shared-host");
    const { publishTokens, prepareDir } = await import("./shared-proxy-host");
    const dir = join(HOME, "proxy");
    prepareDir(dir);
    const up = fakeUpstream();
    signIn(HOME, 5 * 60_000);
    let renewed = 0;
    const auth = { bin: () => AGENT, stateDir: join(HOME, "state", "gemini"), log: () => {}, loginTimeoutMs: 5_000 };
    const spec = { ...hostSide(auth, { upstream: up.url, home: () => HOME, renew: async () => { renewed++; signIn(HOME, 3_600_000); } }), guest: () => {} };
    await publishTokens([{ id: "gemini", proxy: spec }], dir);
    await publishTokens([{ id: "gemini", proxy: spec }], dir);
    expect(renewed).toBe(1);
    const file = join(dir, "token", "d", "gemini.json"), text = readFileSync(file, "utf8");
    expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o700); // closed to everyone else on the box
    expect(text).not.toContain("fake-refresh");
    expect(Object.keys(JSON.parse(text))).toEqual(["authorization", "expiresAt"]);
    expect(JSON.parse(readFileSync(join(dir, "facts", "d", "gemini.json"), "utf8"))).toEqual({ project: PROJECT });
    signIn(HOME, -1000);
    await expect(hostSide(auth, { upstream: up.url, home: () => HOME, renew: async () => {} }).credential()).rejects.toThrow("expired");
    up.stop();
  });
}
