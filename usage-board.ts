// The usage board: SQLite -> the leaderboard payload, the peer export and the owner figure. Used by
// server.ts. Leaderboard figures count every provider; each billing pot counts only its own
// provider's shared-plan tokens of local users.
import type { Database } from "bun:sqlite";
import { isWorkUser, WORK_SUFFIX } from "./transcripts.ts";
import { hostMirror, mirrorPlanName, planAt, type Mirror } from "./plan.ts";
import { makeModelWeight } from "./model-weights.ts";
import { potSchedules, potUsd, splitCents } from "./billing.ts";
import { providerLabel, providerOfModel, type Provider } from "./providers.ts";

export function createUsageBoard({ db, cfg, owner: OWNER }: { db: Database | null; cfg: any; owner: string }) {
  const ROLLING_HOURS = 5, GAUGE_MAX = 5_000_000, HOURLY_HOURS = 168, SPARK_HOURS = 48;
  const ACTIVE_MS = 15 * 60 * 1000;
  // One subscription pot per provider (billing.ts), price effective-dated by month.
  const unknownKeys: string[] = [];
  const POTS = potSchedules(cfg.subscriptionUsd, unknownKeys);
  for (const k of unknownKeys) console.error(`[usage] config subscriptionUsd: unknown key "${k}", nothing is billed for it`);
  const configErrors = unknownKeys.map((k) => `Unknown subscriptionUsd key: ${k}`);
  const subUsdFor = (mk: string) => potUsd(POTS, "claude", mk);
  const { MODEL_WEIGHTS, modelWeight, providerRowWeight } = makeModelWeight(cfg.modelWeights || {});

  const pad = (n: number) => String(n).padStart(2, "0");
  const hourKeyOf = (d: Date) =>
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}`;
  const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const monthLabel = (mk: string) => {
    const [y, m] = mk.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  };

  function rolling(hours: Map<string, any>, metric: string, now: Date, n = ROLLING_HOURS): number {
    let t = 0;
    for (let i = 0; i < n; i++) {
      const b = hours.get(hourKeyOf(new Date(now.getTime() - i * 3600e3)));
      if (b) t += b[metric] || 0;
    }
    return t;
  }
  function sparkSeries(hours: Map<string, any>, now: Date, n: number): number[] {
    const vals: number[] = [];
    for (let i = n - 1; i >= 0; i--) {
      const b = hours.get(hourKeyOf(new Date(now.getTime() - i * 3600e3)));
      vals.push(b ? b.output || 0 : 0);
    }
    return vals;
  }
  // One series per connected plan with output in the window, in the order first used. Each hour's
  // numbers are that plan's own output (hourly_plan, judged per record), never an hour-start lookup.
  function sparkPlans(rows: { plan: string; hour_utc: string; output: number }[], now: Date, n: number, mirror: Mirror): { id: string; name: string; data: number[] }[] {
    const out = new Map<string, number[]>();
    const idx = new Map<string, number>();
    for (let i = 0; i < n; i++) idx.set(hourKeyOf(new Date(now.getTime() - (n - 1 - i) * 3600e3)), i);
    for (const r of [...rows].sort((a, b) => (a.hour_utc < b.hour_utc ? -1 : a.hour_utc > b.hour_utc ? 1 : 0))) {
      const i = idx.get(r.hour_utc);
      if (i == null || !r.output || r.plan === "shared" || r.plan === "box") continue;
      let data = out.get(r.plan);
      if (!data) out.set(r.plan, (data = new Array(n).fill(0)));
      data[i] += r.output;
    }
    return [...out].map(([id, data]) => ({ id, name: mirrorPlanName(mirror, id), data }));
  }
  const qUsers = db?.query("SELECT user FROM cumulative ORDER BY user") as any;
  const qHours = db?.query("SELECT hour_utc, total, output FROM hourly WHERE user = ?") as any;
  const qPlanHours = db?.query("SELECT plan, hour_utc, output FROM hourly_plan WHERE user = ? AND hour_utc >= ?") as any;
  const qCum = db?.query("SELECT * FROM cumulative WHERE user = ?") as any;
  const qMeta = db?.query("SELECT * FROM meta WHERE user = ?") as any;
  // Per-user, per-month, per-model output for the weighted-token metric. Lazy: model_usage only
  // exists once a collector carrying that schema has run.
  let qModelMonth: any = null, qModelMonthChecked = false;
  let qExtModelMonth: any = null, qExtModelMonthChecked = false;
  function externalModelMonthQuery() {
    if (qExtModelMonthChecked || !db) return qExtModelMonth;
    qExtModelMonthChecked = true;
    try {
      if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='external_model_usage'").get())
        qExtModelMonth = db.query("SELECT peer, user, mk, model, sum(output) AS output FROM external_model_usage GROUP BY peer, user, mk, model");
    } catch { qExtModelMonth = null; }
    return qExtModelMonth;
  }
  function modelMonthQuery() {
    if (qModelMonthChecked || !db) return qModelMonth;
    qModelMonthChecked = true;
    try {
      if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='model_usage'").get())
        qModelMonth = db.query("SELECT user, substr(minute_utc,1,7) AS mk, model, sum(output) AS output FROM model_usage GROUP BY user, mk, model");
    } catch { qModelMonth = null; }
    return qModelMonth;
  }

  // Usage of the other providers (db.ts provider_hourly, provider_sessions), prepared once the tables exist.
  let provQ: { users: any; hours: any; sessions: any; models: any; month: any; exportModels: any } | null = null;
  function providerQueries() {
    if (provQ || !db) return provQ;
    try {
      const n = db.query("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('provider_hourly','provider_sessions','provider_model_usage')").get() as { n: number };
      if (n.n < 3) return null;
      provQ = {
        users: db.query("SELECT DISTINCT user FROM provider_hourly ORDER BY user"),
        hours: db.query("SELECT provider, plan, hour_utc, total, output FROM provider_hourly WHERE user = ?"),
        sessions: db.query("SELECT count(*) AS sessions, max(last_activity) AS last FROM provider_sessions WHERE user = ?"),
        models: db.query("SELECT DISTINCT model FROM provider_model_usage WHERE user = ? AND model != '<synthetic>'"),
        month: db.query("SELECT user, provider, substr(minute_utc,1,7) AS mk, model, sum(output) AS output FROM provider_model_usage GROUP BY user, provider, mk, model"),
        exportModels: db.query("SELECT provider, substr(minute_utc,1,7) AS mk, model, sum(output) AS output FROM provider_model_usage WHERE user = ? GROUP BY provider, mk, model"),
      };
    } catch (e) { console.error("[usage] provider tables unreadable:", e); provQ = null; }
    return provQ;
  }
  const providerUsers = (): string[] => (providerQueries()?.users.all() as { user: string }[] | undefined)?.map((r) => r.user) ?? [];
  type ProviderRow = { provider: Provider; plan: string; hour_utc: string; total: number; output: number };
  const providerRows = (row: string): ProviderRow[] => (providerQueries()?.hours.all(row) as ProviderRow[] | undefined) ?? [];
  const providerMeta = (row: string): { sessions: number; last: string | null; models: string[] } => {
    const q = providerQueries();
    if (!q) return { sessions: 0, last: null, models: [] };
    const s = q.sessions.get(row) as { sessions: number; last: string | null };
    return { sessions: s.sessions, last: s.last, models: (q.models.all(row) as { model: string }[]).map((r) => r.model) };
  };
  const later = (a: string | null, b: string | null) => (b && (!a || Date.parse(b) > Date.parse(a)) ? b : a);

  // External-peer queries are prepared lazily: the external_* tables only exist once a
  // collector that carries the newer schema has run. A vanilla DB (or a fresh deploy
  // before the first collector tick) simply has no external users. Memoised once the
  // tables appear so we don't re-check sqlite_master on every build.
  let extQ: { users: any; cum: any; hours: any; meta: any } | null = null;
  function ensureExt() {
    if (extQ || !db) return extQ;
    try {
      const t = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='external_cum'").get();
      if (!t) return null;
      extQ = {
        users: db.query("SELECT DISTINCT peer, user FROM external_cum ORDER BY peer, user"),
        cum: db.query("SELECT * FROM external_cum WHERE peer = ? AND user = ?"),
        hours: db.query("SELECT hour_utc, total, output FROM external_hourly WHERE peer = ? AND user = ?"),
        meta: db.query("SELECT * FROM external_meta WHERE peer = ? AND user = ?"),
      };
    } catch { extQ = null; }
    return extQ;
  }
  // Live weekly percent of a linked claude.ai friend (claudeai_status, written by claudeai-link.ts).
  function claudeaiTag(user: string): string | undefined {
    if (!db) return undefined;
    try {
      const r = db.query("SELECT weekly_pct, error FROM claudeai_status WHERE user = ?").get(user) as { weekly_pct: number | null; error: string | null } | null;
      if (!r) return undefined;
      return r.error ? "link error" : r.weekly_pct == null ? undefined : `weekly ${Math.round(r.weekly_pct)}%`;
    } catch { return undefined; } // table not created yet
  }
  const extKey = (peer: string, user: string) => "ext_" + `${peer}_${user}`.replace(/[^A-Za-z0-9_]/g, "_");

  // Latest claude.ai subscription rate-limit snapshot (the SHARED session + weekly limit everyone
  // on this box draws down, written by subscription-collector.ts). Prepared lazily because
  // subscription_samples only exists once a collector carrying that schema has run; a vanilla/old
  // DB simply reports nothing. Returns the most recent sample, or null when unavailable.
  let qSub: any = null;
  let qSubChecked = false;
  function latestSubscription() {
    if (!db) return null;
    if (!qSubChecked) {
      qSubChecked = true;
      try {
        const t = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='subscription_samples'").get();
        if (t) qSub = db.query("SELECT * FROM subscription_samples ORDER BY ts DESC LIMIT 1");
      } catch { qSub = null; }
    }
    if (!qSub) return null;
    try {
      const r = qSub.get() as any;
      if (!r) return null;
      // All windows are logged in subscription_samples, but the leaderboard surfaces only the Fable
      // per-model window (opus/sonnet/oauth_apps stay in the DB for later analysis, not on the page).
      let fable: { utilization: number | null; resets_at: string | null } | null = null;
      try {
        const ms = r.model_scoped ? JSON.parse(r.model_scoped) : [];
        const f = Array.isArray(ms) ? ms.find((m: any) => /fable/i.test(String(m?.display_name || ""))) : null;
        if (f) fable = { utilization: f.utilization ?? null, resets_at: f.resets_at ?? null };
      } catch { /* malformed JSON -> no fable window */ }
      return {
        subscription: r.subscription ?? null,
        five_hour: { utilization: r.five_hour_util ?? null, resets_at: r.five_hour_reset ?? null },
        seven_day: { utilization: r.seven_day_util ?? null, resets_at: r.seven_day_reset ?? null },
        fable,
        active_users: r.active_users ?? null,
        sampled_at: r.ts ?? null,
      };
    } catch { return null; }
  }

  // A portable snapshot of THIS instance's usage for a trusted peer to pull. Raw hourly
  // buckets (last 45 days) + cumulative + meta per local user, so the puller reconstructs
  // the same gauges against its own clock. Only local users are exported (external users
  // are read from other tables), so peers never chain each other's data.
  // Per-user per-month per-model output, for the weighted metric to travel with the export so a peer's
  // board can weight it (not just count raw output). Lazy: model_usage may not exist on an old DB.
  let qExportModels: any = null, qExportModelsChecked = false;
  function exportModelsQuery() {
    if (qExportModelsChecked || !db) return qExportModels;
    qExportModelsChecked = true;
    try {
      if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='model_usage'").get())
        qExportModels = db.query("SELECT substr(minute_utc,1,7) AS mk, model, sum(output) AS output FROM model_usage WHERE user = ? GROUP BY mk, model");
    } catch { qExportModels = null; }
    return qExportModels;
  }

  // One row per (month, model), because an importer keeps only the last duplicate. A provider row
  // with a bare "claude-…" id goes out as "agy-claude-…", so it never merges into the Claude one.
  function exportModels(emq: any, user: string) {
    const rows = new Map<string, { mk: string; model: string; output: number; provider: Provider }>();
    const add = (mk: string, model: string, output: number, provider: Provider) => {
      const r = rows.get(`${mk}\t${model}`);
      if (r) r.output += output;
      else rows.set(`${mk}\t${model}`, { mk, model, output, provider });
    };
    for (const r of (emq?.all(user) ?? []) as { mk: string; model: string; output: number }[]) add(r.mk, r.model, r.output, "claude");
    for (const r of (providerQueries()?.exportModels.all(user) ?? []) as { provider: string; mk: string; model: string; output: number }[])
      add(r.mk, r.model.startsWith("claude-") ? "agy-" + r.model : r.model, r.output, r.provider);
    return [...rows.values()];
  }

  function buildExport() {
    if (!db) return { peer: OWNER, generated_at: new Date().toISOString(), users: [] };
    const cutoff = hourKeyOf(new Date(Date.now() - 45 * 24 * 3600e3));
    const emq = exportModelsQuery();
    const users: any[] = [];
    // Every provider counts in the hourly and cumulative figures; each model row names its provider.
    for (const user of [...new Set([...(qUsers.all() as any[]).map((r) => r.user as string), ...providerUsers()])].sort()) {
      const cum = (qCum.get(user) as any) || { input: 0, output: 0, cache_creation: 0, cache_read: 0, total: 0 };
      const meta = (qMeta.get(user) as any) || {};
      const byHour = new Map<string, { total: number; output: number }>();
      for (const r of qHours.all(user) as any[]) byHour.set(r.hour_utc, { total: r.total, output: r.output });
      const providerOutput = new Map<string, Record<string, number>>();
      let extraOutput = 0, extraTotal = 0;
      for (const r of providerRows(user)) {
        if (r.hour_utc >= cutoff) {
          const parts = providerOutput.get(r.hour_utc) ?? {};
          parts[r.provider] = (parts[r.provider] || 0) + r.output;
          providerOutput.set(r.hour_utc, parts);
        }
        const h = byHour.get(r.hour_utc) || { total: 0, output: 0 };
        byHour.set(r.hour_utc, { total: h.total + r.total, output: h.output + r.output });
        extraOutput += r.output; extraTotal += r.total;
      }
      const hourly = [...byHour].filter(([hk]) => hk >= cutoff).sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([hour_utc, b]) => ({ hour_utc, total: b.total, output: b.output, provider_output: providerOutput.get(hour_utc) ?? {} }));
      const pm = providerMeta(user);
      const models: string[] = JSON.parse(meta.models || "[]");
      users.push({
        user,
        name: cfg.names?.[user] || titleCase(user),
        cumulative: {
          input: cum.input, output: cum.output + extraOutput,
          cache_creation: cum.cache_creation, cache_read: cum.cache_read, total: cum.total + extraTotal,
        },
        meta: {
          sessions: (meta.sessions || 0) + pm.sessions,
          models: pm.models.length ? JSON.stringify([...new Set([...models, ...pm.models])].sort()) : meta.models || "[]",
          last_activity: later(meta.last_activity || null, pm.last),
        },
        hourly,
        models: exportModels(emq, user),
      });
    }
    return { peer: cfg.exportName || OWNER, generated_at: new Date().toISOString(), users };
  }

  function buildLeaderboard() {
    const now = new Date();
    const monthPrefix = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`;
    const hour0 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
    const hour_ms: number[] = [];
    for (let i = 0; i < HOURLY_HOURS; i++) hour_ms.push(hour0.getTime() - (HOURLY_HOURS - 1 - i) * 3600e3);

    const byMonth: Record<string, Record<string, number>> = {};
    // Weighted output per month per user, from model_usage. A user/month with raw output but no model
    // rows (model tracking started mid-history) falls back to its raw output below, weight 1.
    const wByMonth: Record<string, Record<string, number>> = {};
    // Local rows: wByMonth is model_usage (Claude transcripts, feeds the Claude split), wOther is
    // provider_model_usage by its stored provider. External peers' rows carry every provider in
    // wByMonth; their non-Claude part is also kept in wPeer for its own graph.
    const wOther: Record<string, Record<Provider, Record<string, number>>> = {};
    const wPeer: Record<string, Record<Provider, Record<string, number>>> = {};
    const into = (o: typeof wOther, mk: string, p: Provider) => ((o[mk] ??= {})[p] ??= {});
    const otherWeighted = (mk: string, row: string) => Object.values(wOther[mk] ?? {}).reduce((a, m) => a + (m[row] || 0), 0);
    const mmq = modelMonthQuery();
    if (mmq) for (const r of mmq.all() as any[]) (wByMonth[r.mk] ??= {})[r.user] = (wByMonth[r.mk][r.user] || 0) + (r.output || 0) * modelWeight(r.model);
    for (const r of (providerQueries()?.month.all() ?? []) as { user: string; provider: string; mk: string; model: string; output: number }[]) {
      const m = into(wOther, r.mk, r.provider);
      m[r.user] = (m[r.user] || 0) + r.output * providerRowWeight(r.model);
    }
    // External peers' per-model output, keyed by the same extKey buildLeaderboard uses for their rows,
    // so weightedFor() weights a peer's output when their export carried model detail (raw otherwise).
    const emmq = externalModelMonthQuery();
    if (emmq) for (const r of emmq.all() as any[]) {
      const k = extKey(r.peer, r.user), w = (r.output || 0) * modelWeight(r.model), p = providerOfModel(r.model);
      (wByMonth[r.mk] ??= {})[k] = (wByMonth[r.mk][k] || 0) + w;
      if (w > 0 && (p === "gemini" || p === "openai")) { const m = into(wPeer, r.mk, p); m[k] = (m[k] || 0) + w; }
    }
    const weightedFor = (mk: string, user: string, rawOut: number) => {
      const w = wByMonth[mk]?.[user];
      return w != null ? w : rawOut; // no model breakdown -> count raw output at weight 1
    };
    const users: any[] = [];
    // A "<user>_work" row holds tokens run on an unbilled box login (transcripts.ts accountRouter).
    // The card shows the person's whole usage, so it folds into the user's own card; byMonth (the
    // split, the monthly chart) counts only the billed row.
    const present = new Set((qUsers.all() as any[]).map((r) => r.user as string));
    const otherPresent = providerUsers();
    const bases = [...new Set([...present, ...otherPresent].map((u) => (isWorkUser(u) ? u.slice(0, -WORK_SUFFIX.length) : u)))];
    // Retired agents (cfg.leaderboardHide, stonkbot shut down 2026-11-06) get no card. Their output
    // still goes into byMonth, so the monthly split and its bills stay as they were.
    const hide = new Set<string>(cfg.leaderboardHide || []);
    for (const user of bases) {
      const hours = new Map<string, any>();
      const sharedHours = new Map<string, any>(); // the shared (billed) row alone: the bottom chart's data
      let outTotal = 0, tokTotal = 0, sessions = 0, last: string | null = null, monthOutput = 0, monthWeighted = 0;
      const models = new Set<string>();
      const claudeHours = new Map<string, any>(); // the Claude limit's 5h figure (ownerFigure)
      const planSeries = new Map<string, { provider: Provider; plan: string; hours: Map<string, { output: number }> }>();
      const providerShared = new Map<Provider, Map<string, { output: number }>>(); // shared plan of each other provider
      const addOutput = (m: Map<string, { output: number }>, hk: string, output: number) => m.set(hk, { output: (m.get(hk)?.output || 0) + output });
      for (const row of [user, user + WORK_SUFFIX]) {
        if (otherPresent.includes(row)) {
          for (const r of providerRows(row)) {
            const h = hours.get(r.hour_utc) || { total: 0, output: 0 };
            hours.set(r.hour_utc, { total: h.total + r.total, output: h.output + r.output });
            outTotal += r.output; tokTotal += r.total;
            if (r.hour_utc.slice(0, 7) === monthPrefix) monthOutput += r.output;
            const key = `${r.provider}:${r.plan}`;
            let s = planSeries.get(key);
            if (!s) planSeries.set(key, (s = { provider: r.provider, plan: r.plan, hours: new Map() }));
            addOutput(s.hours, r.hour_utc, r.output);
            if (row === user) {
              let sh = providerShared.get(r.provider);
              if (!sh) providerShared.set(r.provider, (sh = new Map()));
              addOutput(sh, r.hour_utc, r.output);
            }
          }
          const pm = providerMeta(row);
          sessions += pm.sessions; last = later(last, pm.last);
          for (const m of pm.models) models.add(m);
          monthWeighted += otherWeighted(monthPrefix, row);
        }
        if (!present.has(row)) continue;
        const billed = row === user;
        let rowMonth = 0;
        for (const r of qHours.all(row) as any[]) {
          const h = hours.get(r.hour_utc) || { total: 0, output: 0 };
          h.total += r.total; h.output += r.output;
          hours.set(r.hour_utc, h);
          addOutput(claudeHours, r.hour_utc, r.output);
          if (billed) sharedHours.set(r.hour_utc, { total: r.total, output: r.output });
          const mk = r.hour_utc.slice(0, 7);
          if (billed) (byMonth[mk] ??= {})[user] = (byMonth[mk][user] || 0) + r.output;
          if (mk === monthPrefix) rowMonth += r.output;
        }
        const cum = (qCum.get(row) as any) || { output: 0, total: 0 };
        const meta = (qMeta.get(row) as any) || {};
        outTotal += cum.output; tokTotal += cum.total; sessions += meta.sessions || 0;
        for (const m of JSON.parse(meta.models || "[]")) if (!String(m).startsWith("<")) models.add(m);
        if (meta.last_activity && (!last || Date.parse(meta.last_activity) > Date.parse(last))) last = meta.last_activity;
        monthOutput += rowMonth;
        monthWeighted += weightedFor(monthPrefix, row, rowMonth);
      }
      let active = false;
      if (last) { const t = Date.parse(last); if (!isNaN(t)) active = now.getTime() - t <= ACTIVE_MS; }
      if (hide.has(user)) continue;
      const mirror = hostMirror(user), plan = planAt(mirror.periods, now.getTime());
      const sparkFrom = hourKeyOf(new Date(now.getTime() - SPARK_HOURS * 3600e3));
      // One sparkline series per other plan: a provider's shared plan, then its connected plans.
      const otherSeries = [...planSeries.values()].map((s) => ({
        id: `${s.provider}:${s.plan}`,
        name: s.plan === "shared" ? `${providerLabel(s.provider)} shared` : mirrorPlanName(mirror, s.plan),
        data: sparkSeries(s.hours, now, SPARK_HOURS),
      })).filter((s) => s.data.some(Boolean));
      users.push({
        user,
        name: cfg.names?.[user] || titleCase(user),
        host: (cfg.hosts || []).includes(user),
        billed: present.has(user),
        plan,
        tag: plan === "shared" ? null : mirrorPlanName(mirror, plan),
        output_5h: rolling(hours, "output", now),
        output_5h_claude: rolling(claudeHours, "output", now),
        output_total: outTotal,
        tokens_total: tokTotal,
        sessions,
        models: [...models].sort(),
        last_used: last,
        active,
        spark: sparkSeries(hours, now, SPARK_HOURS),
        spark_plans: [...sparkPlans(qPlanHours.all(user, sparkFrom), now, SPARK_HOURS, mirror), ...otherSeries],
        provider_hourly: Object.fromEntries([...providerShared].map(([p, m]) => [p, sparkSeries(m, now, HOURLY_HOURS)])),
        hourly: sparkSeries(sharedHours, now, HOURLY_HOURS), // shared plan only; connected-plan output is not in the chart
        hourly_all: sparkSeries(hours, now, HOURLY_HOURS), // every plan, for the bottom chart's All view
        month_output: monthOutput,
        month_weighted: Math.round(monthWeighted),
      });
    }

    const allUsers = users.filter((u) => u.billed).map((u) => u.user);
    const nameOf = Object.fromEntries(users.map((u) => [u.user, u.name]));
    const months: any[] = [];
    for (const mk of Object.keys(byMonth).sort()) {
      const outs: Record<string, number> = {};
      const wtd: Record<string, number> = {};
      for (const u of allUsers) { outs[u] = byMonth[mk][u] || 0; wtd[u] = weightedFor(mk, u, outs[u]); }
      const total = Object.values(outs).reduce((a, b) => a + b, 0);
      const wtotal = Object.values(wtd).reduce((a, b) => a + b, 0);
      // The subscription is split by WEIGHTED output, so a heavy-model user pays for the load they put
      // on the shared limit, not a flat per-token rate.
      const cents = splitCents(wtd, subUsdFor(mk) * 100);
      const rows = allUsers.map((u) => ({
        user: u, name: nameOf[u], output: outs[u], weighted: Math.round(wtd[u]),
        pct: wtotal ? Math.round((1000 * wtd[u]) / wtotal) / 10 : 0,
        share_usd: cents[u] / 100,
      }));
      rows.sort((a, b) => b.weighted - a.weighted);
      months.push({ key: mk, label: monthLabel(mk), total, weighted_total: Math.round(wtotal), subscription_usd: subUsdFor(mk), rows });
    }

    // The other providers' pots: shared-plan weighted output of local users only (no "_work" rows, no
    // external peers). usage feeds the charts; a pot priced 0 shows each share with $0.
    const localUsers = users.map((u) => u.user as string);
    const anyName = Object.fromEntries(users.map((u) => [u.user, u.name]));
    const shared = new Set<Provider>();
    const monthOf = (mk: string) => {
      let m = months.find((x) => x.key === mk);
      if (!m) {
        months.push((m = { key: mk, label: monthLabel(mk), total: 0, weighted_total: 0, subscription_usd: subUsdFor(mk), rows: [] }));
        months.sort((a, b) => (a.key < b.key ? -1 : 1));
      }
      return m;
    };
    for (const mk of Object.keys(wOther).sort()) {
      const usage: Record<Provider, Record<string, number>> = {};
      const pots: any[] = [];
      for (const [provider, byRow] of Object.entries(wOther[mk]) as [Provider, Record<string, number>][]) {
        const wtd = Object.fromEntries(localUsers.filter((u) => byRow[u] > 0).map((u) => [u, byRow[u]]));
        const wtotal = Object.values(wtd).reduce((a, b) => a + b, 0);
        if (!wtotal) continue;
        shared.add(provider);
        usage[provider] = Object.fromEntries(Object.entries(wtd).map(([u, w]) => [u, Math.round(w)]));
        const usd = potUsd(POTS, provider, mk);
        const cents = splitCents(wtd, usd * 100);
        pots.push({
          provider, label: providerLabel(provider), subscription_usd: usd, weighted_total: Math.round(wtotal),
          rows: Object.keys(wtd).map((u) => ({ user: u, name: anyName[u], weighted: Math.round(wtd[u]), pct: Math.round((1000 * wtd[u]) / wtotal) / 10, share_usd: cents[u] / 100 }))
            .sort((a, b) => b.weighted - a.weighted),
        });
      }
      if (!Object.keys(usage).length) continue;
      const m = monthOf(mk);
      m.usage = usage;
      m.pots = pots;
    }

    const cur: Record<string, number> = {};
    for (const u of allUsers) cur[u] = weightedFor(monthPrefix, u, byMonth[monthPrefix]?.[u] || 0);
    const curTotal = Object.values(cur).reduce((a, b) => a + b, 0);
    const curCents = splitCents(cur, subUsdFor(monthPrefix) * 100);
    for (const u of users) {
      if (!u.billed) { u.share_usd = null; u.month_pct = null; continue; }
      u.share_usd = curCents[u.user] / 100;
      u.month_pct = curTotal ? Math.round((1000 * cur[u.user]) / curTotal) / 10 : 0; // share of WEIGHTED output
    }

    // External peers: shown on the board but deliberately NOT in the split above. They
    // carry an `external` flag (rendered as an "external" chip) and no share_usd, so the
    // fixed subscription bill stays divided only across the local users.
    const eq = ensureExt();
    let peerHoursQ: any = null;
    try {
      if (eq && db!.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_provider_hourly'").get())
        peerHoursQ = db!.query("SELECT provider, hour_utc, output FROM external_provider_hourly WHERE peer = ? AND user = ?");
    } catch (e) { console.error("[usage] peer provider hours unreadable:", e); }
    if (eq) {
      for (const { peer, user } of eq.users.all() as any[]) {
        const hours = new Map<string, any>();
        for (const r of eq.hours.all(peer, user) as any[]) hours.set(r.hour_utc, { total: r.total, output: r.output });
        const cum = (eq.cum.get(peer, user) as any) || { output: 0, total: 0, name: user };
        const meta = (eq.meta.get(peer, user) as any) || {};
        const last = meta.last_activity || null;
        let active = false;
        if (last) { const t = Date.parse(last); if (!isNaN(t)) active = now.getTime() - t <= ACTIVE_MS; }
        let monthOutput = 0;
        for (const [hk, b] of hours) if (hk.slice(0, 7) === monthPrefix) monthOutput += b.output;
        const series = new Map<Provider, Map<string, { output: number }>>();
        for (const r of (peerHoursQ?.all(peer, user) ?? []) as { provider: string; hour_utc: string; output: number }[]) {
          let s = series.get(r.provider);
          if (!s) series.set(r.provider, (s = new Map()));
          s.set(r.hour_utc, { output: r.output });
        }
        users.push({
          user: extKey(peer, user),
          name: cum.name || user,
          host: false,
          external: true,
          peer,
          output_5h: rolling(hours, "output", now),
          output_total: cum.output,
          tokens_total: cum.total,
          sessions: meta.sessions || 0,
          models: JSON.parse(meta.models || "[]").filter((m: string) => !String(m).startsWith("<")),
          last_used: last,
          active,
          spark: sparkSeries(hours, now, SPARK_HOURS),
          spark_plans: [...series].map(([p, m]) => ({ id: `${p}:external`, name: providerLabel(p), data: sparkSeries(m, now, SPARK_HOURS) })).filter((s) => s.data.some(Boolean)),
          peer_hourly: Object.fromEntries([...series].map(([p, m]) => [p, sparkSeries(m, now, HOURLY_HOURS)])),
          hourly: sparkSeries(hours, now, HOURLY_HOURS),
          month_output: monthOutput,
          month_weighted: Math.round(weightedFor(monthPrefix, extKey(peer, user), monthOutput)),
          share_usd: null,
          month_pct: null,
          tag: peer === "claude.ai" ? claudeaiTag(user) : undefined,
        });
      }
    }

    // Peers' non-Claude usage has its own graph, like a plan. It is in no pot.
    const peerProviders = new Set<Provider>();
    for (const mk of Object.keys(wPeer).sort()) {
      const m = monthOf(mk);
      m.peer_usage = {};
      for (const [provider, byKey] of Object.entries(wPeer[mk])) {
        peerProviders.add(provider);
        m.peer_usage[provider] = Object.fromEntries(Object.entries(byKey).map(([k, w]) => [k, Math.round(w)]));
      }
    }

    users.sort((a, b) => (b.month_weighted || 0) - (a.month_weighted || 0) || b.output_total - a.output_total);

    return {
      generated_at: now.toISOString().replace(/\.\d+Z$/, "+00:00"),
      config_errors: configErrors,
      window_hours: ROLLING_HOURS, gauge_max: GAUGE_MAX, subscription_usd: subUsdFor(monthPrefix),
      month_label: monthLabel(monthPrefix), current_month: monthPrefix,
      model_weights: MODEL_WEIGHTS,
      providers: [...shared].sort().map((id) => ({ id, label: providerLabel(id) })),
      peer_providers: [...peerProviders].sort().map((id) => ({ id, label: providerLabel(id) })),
      other_models: [...new Set(users.flatMap((u) => u.models as string[]))].filter((m) => providerOfModel(m) !== "claude" && providerOfModel(m) !== "unknown").sort(),
      months, hour_ms, spark_hours: SPARK_HOURS, users,
      subscription: latestSubscription(),
    };
  }

  function ownerFigure() {
    if (!db) return { output_5h: null, share_usd: null, month_label: null };
    const lb = buildLeaderboard();
    const me = lb.users.find((u: any) => u.user === OWNER) || {};
    return { output_5h: me.output_5h_claude ?? me.output_5h ?? null, share_usd: me.share_usd ?? null, month_label: lb.month_label };
  }

  // An import can create the external tables: look for them again.
  const resetExternal = (): void => { extQ = null; };

  return { buildLeaderboard, buildExport, ownerFigure, resetExternal, rolling, qUsers, qHours, qMeta, ACTIVE_MS };
}
