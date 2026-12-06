// Otroja site worker: serves the static site and a tiny privacy-friendly view counter.
// Data lives in one SQLite-backed Durable Object. No cookies, no personal data:
// visitors are a random id stored in their own browser, hashed again here.
import { DurableObject } from "cloudflare:workers";

const json = (d, s = 200, extra = {}) =>
  new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
const KEY_RE = /^[a-z0-9_-]{1,60}$/i;
const day = (t = Date.now()) => new Date(t + 2 * 3600e3).toISOString().slice(0, 10); // Beirut-ish day

async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].slice(0, 8).map(x => x.toString(16).padStart(2, "0")).join("");
}

export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS views(k TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS seen(d TEXT, v TEXT, k TEXT, PRIMARY KEY(d,v,k));
      CREATE TABLE IF NOT EXISTS visitors(d TEXT, v TEXT, country TEXT, dev TEXT, ref TEXT, PRIMARY KEY(d,v));
      CREATE TABLE IF NOT EXISTS daily(d TEXT, k TEXT, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(d,k));
      CREATE TABLE IF NOT EXISTS ratings(rid TEXT, v TEXT, s INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(rid,v));
      CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY AUTOINCREMENT, rid TEXT, v TEXT, name TEXT, t TEXT, at INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0);`);
  }
  hit(k, v, country, dev, ref) {
    const d = day();
    const fresh = this.sql.exec("INSERT OR IGNORE INTO seen(d,v,k) VALUES(?,?,?) RETURNING 1", d, v, k).toArray().length > 0;
    this.sql.exec("INSERT OR IGNORE INTO visitors(d,v,country,dev,ref) VALUES(?,?,?,?,?)", d, v, country, dev, ref);
    if (fresh) {
      this.sql.exec("INSERT INTO views(k,n) VALUES(?,1) ON CONFLICT(k) DO UPDATE SET n=n+1", k);
      this.sql.exec("INSERT INTO daily(d,k,n) VALUES(?,?,1) ON CONFLICT(d,k) DO UPDATE SET n=n+1", d, k);
    }
    // keep the dedupe table small
    if (Math.random() < 0.01) this.sql.exec("DELETE FROM seen WHERE d < ?", day(Date.now() - 3 * 864e5));
    return fresh;
  }
  // ---- مركز أترجة للدراسات: تقييمات وملاحظات التقارير ----
  rate(rid, v, stars) {
    this.sql.exec("INSERT INTO ratings(rid,v,s,at) VALUES(?,?,?,?) ON CONFLICT(rid,v) DO UPDATE SET s=excluded.s, at=excluded.at", rid, v, stars, Date.now());
    return this.summary(rid, v);
  }
  summary(rid, v = "") {
    const r = this.sql.exec("SELECT COUNT(*) n, COALESCE(AVG(s),0) a FROM ratings WHERE rid=?", rid).toArray()[0];
    const mine = v ? this.sql.exec("SELECT s FROM ratings WHERE rid=? AND v=?", rid, v).toArray()[0] : null;
    return { n: r.n, avg: Math.round(r.a * 10) / 10, mine: mine ? mine.s : 0 };
  }
  addNote(rid, v, name, t) {
    const since = Date.now() - 864e5;
    const recent = this.sql.exec("SELECT COUNT(*) n FROM notes WHERE v=? AND at>?", v, since).toArray()[0].n;
    if (recent >= 5) return { ok: false, error: "limit" };
    this.sql.exec("INSERT INTO notes(rid,v,name,t,at) VALUES(?,?,?,?,?)", rid, v, name, t, Date.now());
    return { ok: true };
  }
  notes(rid, admin = false) {
    const rows = this.sql.exec(`SELECT id, name, t, at, hidden FROM notes WHERE rid=? ${admin ? "" : "AND hidden=0"} ORDER BY at DESC LIMIT 200`, rid).toArray();
    return rows.map(r => ({ id: r.id, name: r.name, t: r.t, at: r.at, ...(admin ? { hidden: r.hidden } : {}) }));
  }
  hideNote(id, hidden) {
    this.sql.exec("UPDATE notes SET hidden=? WHERE id=?", hidden ? 1 : 0, id);
    return { ok: true };
  }
  views() {
    const o = {};
    for (const r of this.sql.exec("SELECT k,n FROM views")) o[r.k] = r.n;
    return o;
  }
  report(days = 30) {
    const since = day(Date.now() - days * 864e5);
    const q = (s, ...a) => this.sql.exec(s, ...a).toArray();
    return {
      generated: new Date().toISOString(),
      totals: {
        visitorsAll: q("SELECT COUNT(DISTINCT v) n FROM visitors")[0].n,
        visitorsToday: q("SELECT COUNT(*) n FROM visitors WHERE d=?", day())[0].n,
        readsAll: q("SELECT COALESCE(SUM(n),0) n FROM views")[0].n,
      },
      perDay: q("SELECT d, COUNT(*) visitors FROM visitors WHERE d>=? GROUP BY d ORDER BY d", since),
      readsPerDay: q("SELECT d, SUM(n) reads FROM daily WHERE d>=? GROUP BY d ORDER BY d", since),
      topAll: q("SELECT k, n FROM views ORDER BY n DESC LIMIT 40"),
      topRecent: q("SELECT k, SUM(n) n FROM daily WHERE d>=? GROUP BY k ORDER BY n DESC LIMIT 25", day(Date.now() - 7 * 864e5)),
      countries: q("SELECT country, COUNT(*) n FROM visitors WHERE d>=? GROUP BY country ORDER BY n DESC LIMIT 12", since),
      devices: q("SELECT dev, COUNT(*) n FROM visitors WHERE d>=? GROUP BY dev ORDER BY n DESC", since),
      refs: q("SELECT ref, COUNT(*) n FROM visitors WHERE d>=? AND ref<>'' GROUP BY ref ORDER BY n DESC LIMIT 12", since),
    };
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    const stub = env.STATS.get(env.STATS.idFromName("otroja"));
    try {
      if (url.pathname === "/api/hit" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const k = String(b.k || ""), v0 = String(b.v || "");
        if (!KEY_RE.test(k) || !v0 || v0.length > 80) return json({ ok: false }, 400);
        const ua = req.headers.get("user-agent") || "";
        if (/bot|crawl|spider|preview|facebookexternalhit|whatsapp/i.test(ua)) return json({ ok: true, bot: true });
        const v = await sha(v0 + (env.SALT || "otroja"));
        const dev = (b.w || 0) < 700 || /Mobi|Android|iPhone/i.test(ua) ? "هاتف" : "كمبيوتر";
        const ref = String(b.r || "").slice(0, 60).replace(/^www\./, "");
        const country = (req.cf && req.cf.country) || "؟";
        await stub.hit(k, v, country, dev, ref);
        return json({ ok: true });
      }
      if (url.pathname.startsWith("/api/r/")) {
        const isAdmin = () => !!env.ADMIN_KEY && (req.headers.get("x-admin-key") || "") === env.ADMIN_KEY;
        const visitor = async v0 => (v0 && v0.length <= 80) ? sha(v0 + (env.SALT || "otroja")) : "";
        if (req.method === "GET") {
          const rid = url.searchParams.get("rid") || "";
          if (!KEY_RE.test(rid)) return json({ error: "bad report" }, 400);
          if (url.pathname === "/api/r/summary") return json(await stub.summary(rid, await visitor(url.searchParams.get("v") || "")));
          if (url.pathname === "/api/r/notes") return json(await stub.notes(rid, isAdmin()));
          return json({ error: "not found" }, 404);
        }
        if (req.method !== "POST") return json({ error: "method" }, 405);
        const b = await req.json().catch(() => ({}));
        const ua = req.headers.get("user-agent") || "";
        if (/bot|crawl|spider/i.test(ua)) return json({ ok: false }, 403);
        if (url.pathname === "/api/r/hide") {
          if (!isAdmin()) return json({ error: "مفتاح غير صحيح" }, 401);
          return json(await stub.hideNote(+b.id || 0, !!b.hidden));
        }
        const rid = String(b.rid || ""), v = await visitor(String(b.v || ""));
        if (!KEY_RE.test(rid) || !v) return json({ ok: false }, 400);
        if (url.pathname === "/api/r/rate") {
          const s = Math.round(+b.s);
          if (!(s >= 1 && s <= 5)) return json({ ok: false }, 400);
          return json(await stub.rate(rid, v, s));
        }
        if (url.pathname === "/api/r/note") {
          const t = String(b.t || "").trim().slice(0, 1500);
          const name = String(b.name || "").trim().slice(0, 40) || "قارئ";
          if (t.length < 3) return json({ ok: false, error: "short" }, 400);
          const r = await stub.addNote(rid, v, name, t);
          return json(r, r.ok ? 200 : 429);
        }
        return json({ error: "not found" }, 404);
      }
      if (url.pathname === "/api/views") return json(await stub.views(), 200, { "cache-control": "public, max-age=60" });
      if (url.pathname === "/api/stats") {
        const key = url.searchParams.get("key") || req.headers.get("x-admin-key") || "";
        if (!env.ADMIN_KEY) return json({ error: "ADMIN_KEY غير مضبوط في إعدادات Cloudflare" }, 503);
        if (key !== env.ADMIN_KEY) return json({ error: "مفتاح غير صحيح" }, 401);
        return json(await stub.report(Math.min(90, +url.searchParams.get("days") || 30)));
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: "server" }, 500);
    }
  },
};
