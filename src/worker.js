// Cloudflare Workers エントリ。旧 Vercel 構成（middleware.js の Basic 認証 + api/*.js + public/）を1本で再現する。
import { vercelAdapter } from "./adapter.js";
import auth from "../api/auth.js";
import callback from "../api/callback.js";
import live_analytics from "../api/live_analytics.js";
import live_ingest from "../api/live_ingest.js";
import live_sessions from "../api/live_sessions.js";
import order_probe from "../api/order_probe.js";
import product_analytics from "../api/product_analytics.js";
import query from "../api/query.js";
import returns_probe from "../api/returns_probe.js";
import shipping_cost from "../api/shipping_cost.js";
import sheet_sync from "../api/sheet_sync.js";
import snapshot from "../api/snapshot.js";
import stock_snapshot from "../api/stock_snapshot.js";

const HANDLERS = {
  auth, callback, live_analytics, live_ingest, live_sessions, order_probe,
  product_analytics, query, returns_probe, shipping_cost, sheet_sync, snapshot, stock_snapshot,
};

// Basic認証をかけないパス（旧 middleware.js の matcher と同じ前方一致）
//   api/live_ingest … 合言葉 LIVE_INGEST_KEY、またはダッシュボードのBasic認証で可
//   api/live_sessions … 合言葉 COLLECT_KEY、またはダッシュボードのBasic認証で可
//   api/callback … TikTok OAuth のリダイレクト先
//   api/sheet_sync … 在庫管理シートの Apps Script が送る（合言葉 SHEET_SYNC_KEY 必須）
//   favicon.svg
const PUBLIC_PREFIXES = ["api/live_ingest", "api/live_sessions", "api/callback", "api/sheet_sync", "favicon.svg"];

function basicAuth(request, env) {
  const user = env.DASH_USER || "";
  const pass = env.DASH_PASS || "";
  if (!user || !pass) {
    // 未設定のまま公開しない（fail closed）
    return new Response(
      JSON.stringify({ error: "認証が未設定です。Cloudflare Workers の環境変数に DASH_USER / DASH_PASS を設定してください。" }),
      { status: 503, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }
  const h = request.headers.get("authorization") || "";
  if (h.startsWith("Basic ")) {
    try {
      const decoded = atob(h.slice(6));
      const i = decoded.indexOf(":");
      const u = i >= 0 ? decoded.slice(0, i) : decoded;
      const p = i >= 0 ? decoded.slice(i + 1) : "";
      if (u === user && p === pass) return null;
    } catch (e) { /* 不正なBase64は未認証扱い */ }
  }
  return new Response("認証が必要です / Authentication required", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="Peak TOKYO Dashboard", charset="UTF-8"',
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

// 旧 Vercel Blob → KV の一時移行口。IMPORT_TOKEN を設定している間だけ有効（移行後は変数を消す）。
// Vercel のダッシュボード（ブラウザ）から PUT で流し込むため、vercel.com からの CORS を許可する。
const IMPORT_CORS = {
  "Access-Control-Allow-Origin": "https://vercel.com",
  "Access-Control-Allow-Methods": "PUT, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-import-token",
};
// GET /_import?t=<IMPORT_TOKEN> … ダウンロード済みの tts-*.json を選んでまとめて送る画面
const IMPORT_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>データ移行</title><body style="font-family:sans-serif;max-width:560px;margin:40px auto;padding:0 16px">
<h2>peak-live データ移行</h2><p>「ダウンロード」フォルダの <b>tts-</b> で始まる7ファイルを全部選んでください。</p>
<input type="file" id="f" multiple accept=".json"><ul id="o"></ul>
<script>
const t=new URLSearchParams(location.search).get("t");
f.onchange=async()=>{for(const file of f.files){const li=document.createElement("li");li.textContent=file.name+" … 送信中";o.append(li);
const name=file.name.replace(/ \\(\\d+\\)(?=\\.json$)/,"");
const r=await fetch("/_import/"+encodeURIComponent(name),{method:"PUT",headers:{"x-import-token":t},body:await file.text()});
li.textContent=name+(r.ok?" ✅ 完了":" ❌ 失敗 "+r.status);}};
</script>`;
async function importBlob(request, env, key) {
  if (!env.IMPORT_TOKEN) return new Response("Not Found", { status: 404 });
  if (request.method === "GET" && key === "") {
    if (new URL(request.url).searchParams.get("t") !== env.IMPORT_TOKEN) return new Response("forbidden", { status: 403 });
    return new Response(IMPORT_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: IMPORT_CORS });
  if (request.method !== "PUT" || request.headers.get("x-import-token") !== env.IMPORT_TOKEN || !/^tts-[a-z-]+\.json$/.test(key)) {
    return new Response("forbidden", { status: 403, headers: IMPORT_CORS });
  }
  const body = await request.text();
  JSON.parse(body); // 壊れたJSONは入れない
  await env.DATA.put(key, body);
  return new Response(JSON.stringify({ ok: true, key, bytes: body.length }), { headers: { ...IMPORT_CORS, "Content-Type": "application/json" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.slice(1);
    if (path === "_import" || path.startsWith("_import/")) return importBlob(request, env, decodeURIComponent(path.slice("_import/".length)));
    // 外部の見張り（Coworkの定期タスク等）用：状態だけを返す（数字や個人情報は返さない）。認証なし
    if (path === "api/status") {
      let h = null; try { h = await env.DATA.get("tts-health.json", { type: "json" }); } catch (e) {}
      const stale = !h || Date.now() - (h.at || 0) > 36 * 3600 * 1000;
      const body = h ? { status: stale ? "ng" : h.overall, checkedAt: new Date(h.at).toISOString(), stale, problems: (h.checks || []).filter((c) => c.status !== "ok").map((c) => ({ item: c.label, status: c.status })) } : { status: "ng", stale: true, problems: [{ item: "自動点検", status: "ng" }] };
      return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    }
    const isPublic = PUBLIC_PREFIXES.some((p) => path.startsWith(p));
    // 公開パスでも Basic 認証が通っていれば「ダッシュボード利用者」として扱う（live_* は合言葉なしで可）
    const dashAuthed = !basicAuth(request, env);
    if (!isPublic && !dashAuthed) return basicAuth(request, env);
    const m = path.match(/^api\/([a-z_]+?)(?:\.js)?\/?$/);
    if (m) {
      const handler = HANDLERS[m[1]];
      if (!handler) return new Response("Not Found", { status: 404 });
      return vercelAdapter(handler, request, { dashAuthed });
    }
    return env.ASSETS.fetch(request);
  },
  // 毎晩 23:50 JST の自動処理。1つの処理ごとに別の呼び出し（自分自身へのサービスバインディング SELF）で動かす。
  // 無料プランは1回の呼び出しで外部通信50回までなので、まとめて動かすと上限を超えるため。
  // 順番: 在庫記録 → 月次の締め（注文読込で履歴スナップショットも自動ロール）→ 着地予想の記録 → 精算の取り込み → 自動点検
  async scheduled(event, env, ctx) {
    const auth = "Basic " + btoa(`${env.DASH_USER || ""}:${env.DASH_PASS || ""}`);
    const jobs = [
      ["stock_snapshot", "GET", "/api/stock_snapshot", null],
      ["close_months", "POST", "/api/query", { mode: "close_months" }],
      ["forecast_snapshot", "POST", "/api/query", { mode: "forecast_snapshot" }],
      ["finance_sync", "POST", "/api/query", { mode: "finance_sync" }],
      ["live_sync", "GET", "/api/live_analytics?mode=live_sync&max=5", null],
      ["health_check", "POST", "/api/query", { mode: "health_check" }],
    ];
    for (const [name, method, path, body] of jobs) {
      const init = { method, headers: { Authorization: auth, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined };
      try {
        let r;
        if (env.SELF) r = await env.SELF.fetch(new Request("https://self.internal" + path, init));
        else r = await vercelAdapter(HANDLERS[path.split("?")[0].split("/").pop()], new Request("https://cron.local" + path, init));
        console.log(name, r.status, (await r.text()).slice(0, 300));
      } catch (e) { console.log(name, "failed", String(e)); }
    }
  },
};
