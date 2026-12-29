import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { openDb } from "./db.ts";
import { sampleExternalPeers } from "./external-collector.ts";
import { tmpTracker } from "./tmpdirs.ts";
import { createUsageBoard } from "./usage-board.ts";

const tmp = tmpTracker();
afterAll(tmp.clean);

test("provider hours round trip across polls, retries and historical corrections", async () => {
  const dir = tmp.dir("peer-hours-");
  const source = openDb(join(dir, "source.db"));
  const db = join(dir, "peer.db");
  const target = openDb(db);
  const config = join(dir, "config.json");
  const earlier = new Date(Date.now() - 7200000).toISOString().slice(0, 13);
  const later = new Date().toISOString().slice(0, 13);
  const board = createUsageBoard({ db: source, cfg: {}, owner: "owner" });
  let legacy = false;
  let output = 40;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    const snapshot = board.buildExport();
    const u = snapshot.users[0];
    u.models = [{ mk: earlier.slice(0, 7), model: "gpt-6.1-sol", output }];
    if (legacy) for (const h of u.hourly) delete h.provider_output;
    return Response.json(snapshot);
  } });
  try {
    await Bun.write(config, JSON.stringify({ db, externalPeers: [{ name: "peer", url: server.url.href }] }));
    source.exec("INSERT INTO cumulative (user) VALUES ('owner')");
    const add = source.prepare("INSERT INTO provider_hourly VALUES ('owner', ?, ?, ?, ?, ?)");
    add.run("openai", "shared", earlier, 10, 10);
    add.run("codex", "personal", earlier, 30, 30);
    add.run("gemini", "shared", later, 15, 15);
    source.prepare("INSERT INTO hourly (user,hour_utc,total,output) VALUES ('owner',?,100,100)").run(later);
    const rows = () => target.query("SELECT provider, hour_utc, output FROM external_provider_hourly ORDER BY hour_utc, provider").values();
    await sampleExternalPeers(config);
    expect(rows()).toEqual([["openai", earlier, 40], ["gemini", later, 15]]);
    source.exec("UPDATE provider_hourly SET output = 20 WHERE plan = 'personal'");
    output = 30;
    await sampleExternalPeers(config);
    await sampleExternalPeers(config);
    expect(rows()).toEqual([["openai", earlier, 30], ["gemini", later, 15]]);
    // An id the charts do not know: nothing is wiped, growth goes to the newest hour that grew.
    add.run("other", "shared", earlier, 1, 1);
    await sampleExternalPeers(config);
    expect(rows()).toEqual([["openai", earlier, 30], ["gemini", later, 15]]);
    source.exec("DELETE FROM provider_hourly WHERE provider = 'other'");
    legacy = true;
    output += 5;
    source.exec("UPDATE hourly SET output = output + 5");
    await sampleExternalPeers(config);
    expect(rows()).toEqual([["openai", earlier, 30], ["gemini", later, 15], ["openai", later, 5]]);
    legacy = false;
    source.exec("DELETE FROM provider_hourly");
    await sampleExternalPeers(config);
    expect(rows()).toEqual([]);
  } finally {
    server.stop(true);
    source.close();
    target.close();
  }
});
