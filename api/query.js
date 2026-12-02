// TikTok Shop Admin API プロキシ（サーバー側のみでトークン使用）。
// フロント public/index.html は POST /api/query を叩く。
//
// 署名アルゴリズム（公式 "Sign your API request" 準拠）:
//   1. sign と access_token を除く全クエリパラメータ → キーを辞書順ソート
//   2. {key}{value} を連結 → 先頭に API パスを付与
//   3. multipart 以外なら body(JSON) を末尾に付与
//   4. APP_SECRET で前後を包む → HMAC-SHA256 → 16進小文字
import crypto from "crypto";
import { blobConfigured as r2Configured } from "../lib/blob.js";
import { loadSheetIndex, normName as sheetNorm } from "../lib/sheet_stock.js";
import { LIVE_HOURS } from "../lib/live_hours.js";
import { PURCHASES, PURCHASES_META } from "../lib/purchases.js";
import { cohortAnalysis } from "../lib/cohort.js";
import { orderAmount, numF, ttFundedDiscount, sellerAmount, refundDeduction, netSales, productPaid, ttProductDiscount, lineSales, setReturnedLines, returnedLineIds, orderVoucher } from "../lib/sales.js";
import { computeForecast, computeReview, snapshotOf, isMicalleProduct, mergeSales } from "../lib/forecast.js";

const API_BASE = "https://open-api.tiktokglobalshop.com";

// ===== 原価（在庫管理シートの基準仕入単価） =====
// 優先: ①シートのSKU（sku_id）②シートの商品（product_id）③シートの商品名 ④推定（上代×係数）
const ASSUME_RATE = 0.5;
export { loadHealth, applyCosts, applyTTInventory, callTT, isExpiredAuth, buildAndSaveSnapshot, snapshotNeedsRebuild, getShop, getAllProducts, saveLiveDaily, loadLiveDaily, saveLiveDailyBulk, loadShippingMonthly, saveShippingMonthly, deleteShippingMonthly, loadLiveSessions, saveLiveSessions, loadLiveCache, saveLiveCache };
// 商品グループ（product_id → 無ければ商品名）でシートを引く
function sheetGroup(sheet, productId, name) {
  return (productId && sheet.byProduct.get(String(productId))) || sheet.byName.get(sheetNorm(name)) || null;
}
// p = { name, productId, skuUnits:{sku_id:個数}, units, listNet, net }
function costFor(p, sheet) {
  let total = 0, fromSheet = 0;
  const g = sheetGroup(sheet, p.productId, p.name);
  for (const [sku, u] of Object.entries(p.skuUnits || {})) {
    const r = sheet.bySku.get(String(sku));
    if (r && r.cost > 0) { total += r.cost * u; fromSheet += u; }
  }
  let rest = (p.units || 0) - fromSheet;
  if (rest > 0 && g && g.cost) { total += g.cost * rest; fromSheet += rest; rest = 0; }
  if (rest > 0) {
    // 推定原価は「上代（値引き前）」基準。上代が無い古いデータのみ実売価格で代用。
    const base = (p.listNet && p.listNet > 0) ? p.listNet : p.net;
    const avg = p.units ? base / p.units : 0;
    total += Math.round(avg * ASSUME_RATE) * rest;
  }
  const source = fromSheet === 0 ? "estimate" : (rest > 0 ? "mixed" : "sheet");
  return { total: Math.round(total), unit: p.units ? Math.round(total / p.units) : (g && g.cost) || 0, source };
}

function calcSign(path, params, bodyStr, secret) {
  const keys = Object.keys(params).filter((k) => k !== "sign" && k !== "access_token").sort();
  let input = path;
  for (const k of keys) input += k + params[k];
  if (bodyStr) input += bodyStr;
  input = secret + input + secret;
  return crypto.createHmac("sha256", secret).update(input, "utf8").digest("hex");
}
function buildQS(params) {
  return Object.keys(params).map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join("&");
}
// すべての外部fetchにタイムアウトを付ける（上流ハング＝関数タイムアウトの主因を防ぐ）。
async function fetchWithTimeout(url, opts, ms) {
  const ctrl = ("AbortController" in globalThis) ? new AbortController() : null;
  const t = ctrl ? setTimeout(() => ctrl.abort(), ms || 8000) : null;
  try { return await fetch(url, ctrl ? { ...(opts || {}), signal: ctrl.signal } : (opts || {})); }
  finally { if (t) clearTimeout(t); }
}
// ===== アクセストークン自動更新（refresh_token使用）=====
// access_token は約7日で失効するが、refresh_token があれば自動で取り直す（手作業不要）。
// H-6: 更新後のrefresh_tokenはBlobに永続化し、コールドスタートや回転運用でも失効しないようにする。
//      同時に走るrefreshは1本に集約（single-flight）して競合・多重更新を防ぐ。
let tokenState = null; // { access, exp, refresh }
let tokenLoadPromise = null;
let refreshPromise = null;
const TOKEN_BLOB_PATH = "tts-token-state.json";
// 保存済みトークンを読む。同時に来たリクエストは同じ読み込みを待つ（読み終わる前に古いトークンで叩かない）。
// force=true … 他の処理（別のサーバー）がトークンを更新した可能性があるときに読み直す。
function loadTokenStateFromBlob(force) {
  if (tokenLoadPromise && !force) return tokenLoadPromise;
  tokenLoadPromise = (async () => {
    if (!blobConfigured()) return;
    try {
      const { get } = await import("../lib/blob.js");
      const res = await get(TOKEN_BLOB_PATH, { access: "private" });
      if (!res || res.statusCode !== 200 || !res.stream) return;
      const j = JSON.parse(await new Response(res.stream).text());
      if (j && j.access && j.refresh && (!tokenState || (Number(j.exp) || 0) >= (tokenState.exp || 0))) tokenState = { access: j.access, exp: Number(j.exp) || 0, refresh: j.refresh, refreshExp: Number(j.refreshExp) || null };
    } catch (e) { /* 未作成は無視 */ }
  })();
  return tokenLoadPromise;
}
async function saveTokenStateToBlob() {
  if (!blobConfigured() || !tokenState) return;
  try {
    const { put } = await import("../lib/blob.js");
    await put(TOKEN_BLOB_PATH, JSON.stringify({ access: tokenState.access, exp: tokenState.exp, refresh: tokenState.refresh, refreshExp: tokenState.refreshExp || null, savedAt: Date.now() }), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  } catch (e) { /* 保存失敗は無視（次回再試行） */ }
}
function isExpiredAuth(j) {
  if (!j) return false;
  const m = String(j.message || "").toLowerCase();
  const codeBad = [105000, 105001, 105002, 36004003, 36004004].includes(Number(j.code));
  return codeBad || /expired|x-tts-access-token|access_token.*(expired|invalid)|invalid.*access_token|credential/.test(m);
}
async function doRefreshAccessToken(env) {
  // 最新のrefresh_token（Blob由来があれば優先、無ければ環境変数）を使う。
  const refreshTok = (tokenState && tokenState.refresh) || env.refresh;
  if (!refreshTok) throw new Error("TTS_REFRESH_TOKEN が未設定です（初回のみ /api/auth で認可し、TTS_REFRESH_TOKEN を環境変数に設定してください）");
  const url = "https://auth.tiktok-shops.com/api/v2/token/refresh" +
    "?app_key=" + encodeURIComponent(env.key) +
    "&app_secret=" + encodeURIComponent(env.secret) +
    "&refresh_token=" + encodeURIComponent(refreshTok) +
    "&grant_type=refresh_token";
  const r = await fetchWithTimeout(url, { method: "GET", headers: { "Content-Type": "application/json" } }, 8000);
  const text = await r.text();
  let j = {}; try { j = JSON.parse(text); } catch (e) {}
  const d = j.data || {};
  if (!d.access_token) throw new Error("アクセストークンの自動更新に失敗: " + (j.message || ("HTTP " + r.status)) + "（refresh_token が失効している可能性。/api/auth で再認可してください）");
  const ttl = Number(d.access_token_expire_in || 0);
  // refresh_token の期限（TikTokは秒のUNIX時刻で返す。万一「残り秒数」ならそれとして扱う）
  const rexp = Number(d.refresh_token_expire_in || 0);
  const refreshExp = rexp > 1e9 ? rexp * 1000 : rexp > 0 ? Date.now() + rexp * 1000 : (tokenState && tokenState.refreshExp) || null;
  tokenState = { access: d.access_token, exp: Date.now() + Math.max(60, ttl - 120) * 1000, refresh: d.refresh_token || refreshTok, refreshExp };
  await saveTokenStateToBlob(); // 回転した新しいrefresh_tokenを永続化
  return tokenState.access;
}
function refreshAccessToken(env) {
  // single-flight: 進行中のrefreshがあれば共有して多重更新を防ぐ
  if (refreshPromise) return refreshPromise;
  refreshPromise = doRefreshAccessToken(env).finally(() => { refreshPromise = null; });
  return refreshPromise;
}
function activeToken(env) {
  if (tokenState && tokenState.access && Date.now() < tokenState.exp) return tokenState.access;
  return env.token; // 起動直後は環境変数の固定トークン（失効していれば下で自動更新）
}
async function doRequest({ path, method, query, bodyObj, env, shopCipher }, token) {
  const ts = Math.floor(Date.now() / 1000).toString();
  const params = { app_key: env.key, timestamp: ts, ...query };
  if (shopCipher) params.shop_cipher = shopCipher;
  const bodyStr = bodyObj ? JSON.stringify(bodyObj) : "";
  params.sign = calcSign(path, params, bodyStr, env.secret);
  const url = `${API_BASE}${path}?${buildQS(params)}`;
  let r;
  try {
    r = await fetchWithTimeout(url, {
      method, headers: { "Content-Type": "application/json", "x-tts-access-token": token },
      body: bodyObj ? bodyStr : undefined,
    }, 15000);
  } catch (e) {
    // タイムアウト/中断は一時エラー扱いにして上位でリトライさせる
    return { code: 98001001, message: `request aborted/timeout: ${String((e && e.message) || e)}` };
  }
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch (e) { json = { code: -1, message: `HTTP ${r.status}: ${text.slice(0, 200)}` }; }
  return json;
}
function isTransient(j) {
  if (!j) return false;
  const code = Number(j.code);
  const m = String(j.message || "").toLowerCase();
  return code === 98001001 || /internal error|try again|timeout|temporarily|rate limit|too many request|service.*unavailable|503|504/.test(m);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function callTT(opts) {
  const { method = "GET", query = {}, bodyObj = null } = opts;
  opts.method = method; opts.query = query; opts.bodyObj = bodyObj;
  await loadTokenStateFromBlob(); // 永続化済みトークン（回転後のrefresh含む）を先に読む
  const canRefresh = () => !!(opts.env.refresh || (tokenState && tokenState.refresh));
  // 期限切れが分かっているなら、失敗する呼び出しをせずに先に更新する
  if (tokenState && Date.now() >= tokenState.exp && canRefresh()) { try { await refreshAccessToken(opts.env); } catch (e) { await loadTokenStateFromBlob(true); } }
  let j;
  for (let attempt = 0; attempt < 4; attempt++) {
    j = await doRequest(opts, activeToken(opts.env));
    if (isExpiredAuth(j)) {
      // 別のサーバーが先にトークンを更新していることがある（更新すると古いrefresh_tokenは使えなくなる）。
      // まず保存済みのトークンを読み直し、それでも駄目なときだけ自分で更新する。
      const before = activeToken(opts.env);
      await loadTokenStateFromBlob(true);
      if (activeToken(opts.env) !== before) j = await doRequest(opts, activeToken(opts.env));
      if (isExpiredAuth(j) && canRefresh()) {
        try { const fresh = await refreshAccessToken(opts.env); j = await doRequest(opts, fresh); }
        catch (e) {
          // 更新が同時に走って負けた場合：少し待って、勝った側が保存したトークンで取り直す
          await sleep(1500); await loadTokenStateFromBlob(true);
          if (activeToken(opts.env) !== before) j = await doRequest(opts, activeToken(opts.env));
          if (isExpiredAuth(j)) return { code: (j && j.code) || -1, message: (j && j.message ? j.message + " / " : "") + String(e.message || e) };
        }
      }
    }
    if (isTransient(j) && attempt < 3) { await sleep(700 * (attempt + 1)); continue; }
    break;
  }
  return j;
}

let cachedShop = null;
async function getShop(env) {
  if (process.env.TTS_SHOP_CIPHER) {
    cachedShop = cachedShop || { cipher: process.env.TTS_SHOP_CIPHER, name: env.store || "", region: "JP" };
    return cachedShop;
  }
  if (cachedShop) return cachedShop;
  const j = await callTT({ path: "/authorization/202309/shops", method: "GET", env });
  if (j.code !== 0) throw new Error("shops: " + (j.message || JSON.stringify(j)));
  const shops = (j.data && j.data.shops) || [];
  const s = shops[0];
  if (!s) throw new Error("認可済みショップが見つかりません（インストール/トークンを確認）");
  cachedShop = { cipher: s.cipher, name: s.name, region: s.region };
  return cachedShop;
}

async function fetchOrders(env, shopCipher, ge, lt) {
  const orders = [];
  let pageToken = "";
  for (let i = 0; i < 120; i++) {
    const query = { page_size: "100", sort_field: "create_time", sort_order: "ASC" };
    if (pageToken) query.page_token = pageToken;
    const bodyObj = { create_time_ge: ge, create_time_lt: lt };
    const j = await callTT({ path: "/order/202309/orders/search", method: "POST", query, bodyObj, env, shopCipher });
    if (j.code !== 0) throw new Error("orders: " + (j.message || JSON.stringify(j)));
    const d = j.data || {};
    (d.orders || []).forEach((o) => orders.push(o));
    pageToken = d.next_page_token || "";
    if (!pageToken) break;
  }
  return orders;
}

// ===== 返品・返金（after-sale / returns） =====
// 発送前キャンセル(CANCELLED)は売上に未計上なので引かない。
// 返金済み(返品/返金 完了)は売上に計上済みなので、その金額を売上から引く。
function pickAmount(obj) {
  // refund_amount が {amount:"123"} / {refund_total:{amount}} / 数値 等のどれでも拾う
  if (obj == null) return 0;
  if (typeof obj === "number") return obj;
  if (typeof obj === "string") { const n = Number(obj.replace(/[^\d.\-]/g, "")); return isFinite(n) ? n : 0; }
  if (typeof obj === "object") {
    if (obj.amount != null) return pickAmount(obj.amount);
    for (const k of ["refund_total", "refund_amount", "total_amount", "value"]) if (obj[k] != null) return pickAmount(obj[k]);
  }
  return 0;
}
function isRefundCompleted(status) {
  const s = String(status || "").toUpperCase();
  return /COMPLETE/.test(s) || /REFUND_SUCCESS/.test(s) || s === "REFUNDED";
}
async function fetchReturns(env, shopCipher, ge, lt) {
  const out = [];
  let pageToken = "";
  for (let i = 0; i < 120; i++) {
    const query = { page_size: "50", sort_field: "create_time", sort_order: "ASC" };
    if (pageToken) query.page_token = pageToken;
    const bodyObj = { create_time_ge: ge, create_time_lt: lt };
    const j = await callTT({ path: "/return_refund/202309/returns/search", method: "POST", query, bodyObj, env, shopCipher });
    if (j.code !== 0) throw new Error("returns: " + (j.message || JSON.stringify(j)));
    const d = j.data || {};
    (d.return_orders || d.returns || []).forEach((r) => out.push(r));
    pageToken = d.next_page_token || "";
    if (!pageToken) break;
  }
  return out;
}
let refundCache = null;
const REFUND_TTL_MS = 10 * 60 * 1000;
async function getRefundsByOrder(env, shopCipher) {
  if (refundCache && refundCache.key === shopCipher && Date.now() - refundCache.ts < REFUND_TTL_MS) return refundCache.val;
  const now = Math.floor(Date.now() / 1000);
  const ge = now - LOOKBACK_DAYS * 24 * 3600;
  const lt = now + 24 * 3600;
  let byOrder = {}, linesByOrder = {}, completed = 0, total = 0, refundTotal = 0, err = null;
  try {
    const list = await fetchReturns(env, shopCipher, ge, lt);
    for (const r of list) {
      total += 1;
      const status = r.return_status || r.refund_status || r.status || "";
      if (!isRefundCompleted(status)) continue;
      const oid = String(r.order_id || r.orderId || (r.order && r.order.id) || "");
      const amt = pickAmount(r.refund_amount || r.refund || r.refund_total || r);
      if (amt > 0) { if (oid) byOrder[oid] = (byOrder[oid] || 0) + amt; completed += 1; refundTotal += amt; }
      // 返品された明細ID（明細単位で売上から引くため）
      const rl = r.return_line_items || r.line_items || [];
      for (const x of rl) { const lid = String(x.order_line_item_id || x.line_item_id || ""); if (oid && lid) (linesByOrder[oid] = linesByOrder[oid] || []).push(lid); }
    }
  } catch (e) { err = String((e && e.message) || e); }
  // 締め済みの月の返金額（APIの400日を過ぎても引き続き差し引く）
  try {
    const arch = await loadArchive();
    for (const k of Object.keys(arch.refunds)) if (!(k in byOrder)) byOrder[k] = arch.refunds[k];
    for (const k of Object.keys(arch.returnedLines || {})) if (!(k in linesByOrder)) linesByOrder[k] = arch.returnedLines[k];
  } catch (e) {}
  for (const k of Object.keys(linesByOrder)) linesByOrder[k] = [...new Set(linesByOrder[k])];
  setReturnedLines(linesByOrder);
  const refundOrders = Object.keys(byOrder).length;
  const val = { byOrder, linesByOrder, completed, total, refundTotal, refundOrders, error: err };
  refundCache = { key: shopCipher, ts: Date.now(), val };
  return val;
}
// H-3: 返金APIを新規に叩かず、温かいキャッシュがあればそれだけ返す（lightモード用）。無ければnull。
function peekRefundCache(shopCipher) {
  if (refundCache && refundCache.key === shopCipher && Date.now() - refundCache.ts < REFUND_TTL_MS) return refundCache.val;
  return null;
}

// ===== スナップショット高速化（Vercel Blob） =====
// 過去注文を1ファイルに「冷凍保存」し、毎回は直近のみAPI取得して合体する。
const LOOKBACK_DAYS = 400;          // スナップショット未設定時のフル取得日数
const COLD_INIT_DAYS = 90;          // H-1: スナップショット不在の初回は直近この日数だけ取得（フル400日はHobbyでタイムアウトするため）。全期間は /api/snapshot（履歴を更新）で後追い構築。
const SNAPSHOT_SCHEMA = 6;          // H-5: trimOrderの構造版数（tt_funded/user_id/buyer_name を含む=2、list_total(上代)を含む=3、product_id/sku_id(シート原価の照合用)を含む=4、売上定義用の sub_total・送料・明細ID/明細割引を含む=5）。古い版数のスナップショットは再構築を促す。
const SNAPSHOT_OVERLAP_DAYS = 1;    // 直近の状態変化(キャンセル等)を取りこぼさない重複日数
const REFRESH_MIN_DAYS = 52;       // 締め前の月（最長で前月1日〜今日＝約51日）を毎回まるごと取り直す        // 直近この日数は毎回再取得し、最新項目(TT負担クーポン等)で上書き
const ROLL_THRESHOLD_SEC = 6 * 3600; // 基準日がこれ以上前なら自動ロール（前進）して保存
const ORDER_TTL_MS = 10 * 60 * 1000;
const SNAP_PATH = "tts-orders-snapshot.json";
const PROD_PATH = "tts-products-snapshot.json";
const PROD_BLOB_TTL_MS = 60 * 60 * 1000; // 商品在庫キャッシュ: 1時間
let orderCache = null;
let lastSnapInfo = null;            // 直近getAllOrders時のスナップショット情報（handlerで返す）
let snapMem = null;                 // Blob内容のメモリキャッシュ

function hashId(s) {
  if (!s) return "";
  return "b" + crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 16);
}
// 注文から受取人名（購入者の特定用）を取り出す。APIバージョン差を吸収して複数候補から拾う。
function recipientName(o) {
  const r = o.recipient_address || o.recipientAddress || o.recipient || {};
  return r.name || r.full_name || r.receiver_name || o.buyer_name || "";
}
// aggregateが必要とする最小フィールドだけに整形。
// 購入者の特定（キャンセル分析の「誰」）のため、TikTok user_id と 受取人名 を保持する。
// 保存先のVercel Blobは非公開ストアで、店舗オーナー自身の注文データのみを扱う。
// 金額項目を数値で取り出す（無ければ null＝「取れていない」と区別する）
function pick(obj, k) { if (!obj || obj[k] === undefined || obj[k] === null || obj[k] === "") return null; const x = Number(obj[k]); return isFinite(x) ? x : null; }
function trimOrder(o) {
  return {
    id: o.id,
    create_time: o.create_time,
    status: o.status || o.order_status || "",
    payment: {
      total_amount: orderAmount(o), currency: (o.payment && o.payment.currency) || "JPY", tt_funded: ttFundedDiscount(o), list_total: originalProductPrice(o),
      // 売上の定義（lib/sales.js）用：商品だけのお客様支払額・送料・TikTok負担の商品割引／送料割引
      sub_total: pick(o.payment, "sub_total"), shipping_fee: pick(o.payment, "shipping_fee"),
      platform_discount: pick(o.payment, "platform_discount"), shipping_fee_platform_discount: pick(o.payment, "shipping_fee_platform_discount"),
    },
    user_id: o.user_id || o.buyer_email || "",
    buyer_name: recipientName(o),
    line_items: (o.line_items || []).map((li) => ({
      id: String(li.id || ""),
      product_name: li.product_name || li.sku_name || "(商品名なし)",
      sku_name: li.sku_name || "",
      sale_price: Number(li.sale_price || 0) || 0,
      original_price: pick(li, "original_price"), seller_discount: pick(li, "seller_discount"), platform_discount: pick(li, "platform_discount"),
      seller_sku: li.seller_sku || li.sku_id || "",
      // LIVE配信の部屋ID。値あり＝LIVE経由、""＝LIVE以外。項目が無い（undefined）古い注文は「不明」
      room_id: li.room_id != null && li.room_id !== "" && li.room_id !== "0" ? String(li.room_id) : "",
      product_id: li.product_id || "",
      sku_id: li.sku_id || "",
    })),
  };
}
function blobConfigured() {
  // KVバインディング(DATA)の有無で判定
  return r2Configured();
}
// 履歴スナップショットの自動更新判定（毎日の定期処理から呼ぶ）：無い／版数が古い／7日以上前 なら作り直す
const SNAPSHOT_AUTO_DAYS = 7;
async function snapshotNeedsRebuild() {
  const snap = await loadSnapshot();
  if (!snap) return { rebuild: true, reason: "スナップショットなし" };
  if ((snap.schemaVersion || 1) < SNAPSHOT_SCHEMA) return { rebuild: true, reason: "版数が古い " + snap.schemaVersion + "→" + SNAPSHOT_SCHEMA };
  const ageDays = (Date.now() - (snap.builtAt || 0)) / 86400000;
  if (ageDays >= SNAPSHOT_AUTO_DAYS) return { rebuild: true, reason: Math.floor(ageDays) + "日前" };
  return { rebuild: false, reason: Math.floor(ageDays) + "日前に更新済み" };
}
async function loadSnapshot() {
  if (snapMem && Date.now() - snapMem._ts < ORDER_TTL_MS) return snapMem;
  if (!blobConfigured()) return null;
  try {
    const { get } = await import("../lib/blob.js");
    const res = await get(SNAP_PATH, { access: "private" });
    if (!res || res.statusCode !== 200 || !res.stream) return null;
    const text = await new Response(res.stream).text();
    const j = JSON.parse(text);
    snapMem = { builtAt: j.builtAt, cutoffTs: j.cutoffTs, orders: j.orders || [], schemaVersion: Number(j.schemaVersion) || 1, _ts: Date.now() };
    return snapMem;
  } catch (e) { return null; }
}
async function saveSnapshotData(data) {
  const payload = { schemaVersion: SNAPSHOT_SCHEMA, ...data }; // H-5: 版数を必ず記録
  const { put } = await import("../lib/blob.js");
  await put(SNAP_PATH, JSON.stringify(payload), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  snapMem = { builtAt: data.builtAt, cutoffTs: data.cutoffTs, orders: data.orders, schemaVersion: SNAPSHOT_SCHEMA, _ts: Date.now() };
}
async function buildAndSaveSnapshot(env, shopCipher) {
  const now = Math.floor(Date.now() / 1000);
  const ge = now - LOOKBACK_DAYS * 24 * 3600;
  const lt = now + 24 * 3600;
  const raw = await fetchOrders(env, shopCipher, ge, lt);
  const orders = raw.map(trimOrder);
  await saveSnapshotData({ builtAt: Date.now(), cutoffTs: now, orders });
  orderCache = null; // 次回再構築
  return { count: orders.length, builtAt: snapMem.builtAt };
}
// ===== 月次の確定データ（締めた月は400日を過ぎても消えない） =====
// TikTokの注文APIとスナップショットは直近400日分しか持たないため、古い月から順に見えなくなっていく。
// 月末から CLOSE_AFTER_DAYS 日が過ぎた月は「確定」として、その月の注文と返金額をKVに月ごとに保存する。
// 以降その月は、APIの値ではなくこの確定データを正として集計する（再読み込みしても数字が変わらない）。
const ARCHIVE_INDEX = "tts-orders-archive-index.json";
const ARCHIVE_KEY = (m) => `tts-orders-archive-${m}.json`;
const CLOSE_AFTER_DAYS = 15; // 翌月15日に確定（TikTokの精算・振込額が確定する日に合わせる。例: 11月分は12月15日に締める）
let archiveMem = null;
function jstMonthOf(t) { return new Date(((Number(t) || 0) + 9 * 3600) * 1000).toISOString().slice(0, 7); }
async function loadArchive() {
  if (archiveMem && Date.now() - archiveMem._ts < ORDER_TTL_MS) return archiveMem;
  const empty = { months: {}, orders: [], refunds: {}, _ts: Date.now() };
  if (!blobConfigured()) return empty;
  try {
    const { get } = await import("../lib/blob.js");
    const ri = await get(ARCHIVE_INDEX);
    if (!ri || !ri.stream) { archiveMem = empty; return empty; }
    const idx = JSON.parse(await new Response(ri.stream).text());
    const months = idx.months || {};
    const orders = [], refunds = {};
    for (const m of Object.keys(months).sort()) {
      const r = await get(ARCHIVE_KEY(m));
      if (!r || !r.stream) continue;
      const j = JSON.parse(await new Response(r.stream).text());
      for (const o of j.orders || []) orders.push(o);
      Object.assign(refunds, j.refunds || {});
    }
    archiveMem = { months, orders, refunds, _ts: Date.now() };
    return archiveMem;
  } catch (e) { return empty; }
}
// 締め処理。まだ締めていない月のうち、月末からCLOSE_AFTER_DAYS日が過ぎた月を保存する。
// 返金APIの取得に失敗しているときは呼ばない（返金0円のまま確定してしまうため）。
async function closeMonths(allOrders, refundByOrder) {
  if (!blobConfigured()) return { ok: false, error: "KV未設定" };
  const arch = await loadArchive();
  const now = Math.floor(Date.now() / 1000);
  const byMonth = {};
  for (const o of allOrders) { const m = jstMonthOf(o.create_time); (byMonth[m] = byMonth[m] || []).push(o); }
  const months = { ...arch.months };
  const closed = [];
  const { put } = await import("../lib/blob.js");
  const dataStart = Object.keys(byMonth).sort()[0];
  for (const m of Object.keys(byMonth).sort()) {
    if (months[m]) continue;
    const [y, mo] = m.split("-").map(Number);
    const monthEnd = Date.UTC(y, mo, 1) / 1000 - 9 * 3600; // 翌月1日 0時（日本時間）
    if (now < monthEnd + (CLOSE_AFTER_DAYS - 1) * 86400) continue; // 翌月CLOSE_AFTER_DAYS日の0時以降（その日の23:50の定期処理で締める）
    // 返品された明細IDも一緒に保存（400日を過ぎても明細単位で引けるように）
    const orders = byMonth[m].map((o) => { const ids = returnedLineIds(o); return ids.length ? { ...o, returned_line_ids: ids } : o; });
    const refunds = {};
    let sales = 0, valid = 0, firstT = Infinity;
    for (const o of orders) {
      const rf = refundByOrder[o.id] || 0;
      if (rf > 0) refunds[o.id] = rf;
      firstT = Math.min(firstT, Number(o.create_time) || Infinity);
      if (EXCLUDE.has(o.status || o.order_status || "")) continue;
      const sa = sellerAmount(o);
      sales += Math.max(0, sa - refundDeduction(o, rf)); valid++;
    }
    await put(ARCHIVE_KEY(m), JSON.stringify({ month: m, closedAt: Date.now(), orders, refunds }));
    const firstDay = new Date((firstT + 9 * 3600) * 1000).toISOString().slice(0, 10);
    months[m] = { closedAt: Date.now(), orders: orders.length, validOrders: valid, sales: Math.round(sales), firstOrderDate: firstDay, partial: m === dataStart && firstDay.slice(8) !== "01" };
    closed.push(m);
  }
  if (closed.length) {
    await put(ARCHIVE_INDEX, JSON.stringify({ updated: Date.now(), closeAfterDays: CLOSE_AFTER_DAYS, months }));
    archiveMem = null; orderCache = null;
  }
  return { ok: true, closed, months };
}

// 配信外の購入（注文明細に配信IDが無い＝商品カード・動画経由）の分析。
// 配信の時間帯は、配信IDごとの注文の最初〜最後の時刻で推定する（配信中に注文が無い時間は分からない）。
function offLiveAnalysis(valid, ge, lt, refunds, rankByOrder) {
  const sess = {}; // room_id -> [start, end]
  const liveProdTimes = {}; // 商品名 -> 配信で売れた時刻
  for (const o of valid) {
    const t = Number(o.create_time) || 0;
    if (t < ge - 8 * 86400 || t >= lt) continue;
    for (const li of o.line_items || []) {
      if (!li.room_id) continue;
      const s = sess[li.room_id] || (sess[li.room_id] = [t, t]); if (t < s[0]) s[0] = t; if (t > s[1]) s[1] = t;
      (liveProdTimes[li.product_name] = liveProdTimes[li.product_name] || []).push(t);
    }
  }
  const S = Object.values(sess).sort((a, b) => a[0] - b[0]);
  const bucket = (t) => {
    let lastEnd = null;
    for (const [a, b] of S) { if (t >= a - 900 && t <= b + 1800) return "配信中"; if (b < t) lastEnd = b; }
    if (lastEnd == null) return "配信なし";
    const h = (t - lastEnd) / 3600;
    return h <= 3 ? "配信終了から3時間以内" : h <= 24 ? "配信終了から24時間以内" : "配信から24時間超";
  };
  const add = (m, k, v) => { const x = m[k] || (m[k] = { sales: 0, orders: 0 }); x.sales += v; x.orders += 1; };
  const byTime = {}, byBuyer = {}, byProduct = {};
  let total = 0, orders = 0, unknown = 0;
  for (const o of valid) {
    const t = Number(o.create_time) || 0;
    if (!(t >= ge && t < lt)) continue;
    const lis = o.line_items || [];
    if (lis.some((li) => li.room_id === undefined)) { unknown++; continue; }
    if (lis.some((li) => li.room_id)) continue; // 配信IDのある注文（配信中の購入）は除く
    const net = Math.max(0, sellerAmount(o) - refundDeduction(o, refunds[o.id] || 0));
    if (net <= 0) continue;
    total += net; orders++;
    add(byTime, bucket(t), net);
    add(byBuyer, (rankByOrder[o.id] || 1) > 1 ? "既存顧客（2回目以降）" : "新規（初めての購入）", net);
    const inLive = lis.some((li) => (liveProdTimes[li.product_name] || []).some((x) => x <= t && x >= t - 7 * 86400));
    add(byProduct, inLive ? "直近7日に配信で売れた商品" : "配信で売れていない商品", net);
  }
  const fin = (m) => Object.entries(m).map(([k, v]) => ({ key: k, sales: Math.round(v.sales), orders: v.orders, share: total ? v.sales / total : 0 })).sort((a, b) => b.sales - a.sales);
  return { total: Math.round(total), orders, sessions: S.length, unknownOrders: unknown, byTime: fin(byTime), byBuyer: fin(byBuyer), byProduct: fin(byProduct) };
}

// ===== 精算（TikTokからの振込）のすり合わせ =====
// 毎晩の定期処理で、TikTokの精算（日次の statement）と注文ごとの精算明細を少しずつKVに貯める。
// 無料プランは1回の処理で外部呼び出し50回までなので、1回あたり FIN_BUDGET 回までにして続きは次回へ。
// 精算明細の revenue_amount（割引前−セラー割引＝TikTok負担の割引を含む）は、このツールの売上の定義と同じ基準。
const FIN_PATH = "tts-finance.json";
const FIN_BUDGET = 30;
const FIN_START = "2026-11-01"; // ここから取り込む（11月分をさかのぼって照合するため）
async function loadFinance() {
  const empty = { statements: {}, txns: {}, payments: {}, lastSync: null };
  try { const { get } = await import("../lib/blob.js"); const r = await get(FIN_PATH); if (!r || !r.stream) return empty; const j = JSON.parse(await new Response(r.stream).text()); return { ...empty, ...j }; } catch (e) { return empty; }
}
async function saveFinance(f) { const { put } = await import("../lib/blob.js"); await put(FIN_PATH, JSON.stringify(f)); }
const n0 = (v) => { const x = Number(v); return isFinite(x) ? x : 0; };
async function syncFinance(env, shopCipher, budget = FIN_BUDGET) {
  const f = await loadFinance();
  let calls = 0; const errors = [];
  const now = Math.floor(Date.now() / 1000);
  const startTs = Math.floor(Date.parse(FIN_START + "T00:00:00+09:00") / 1000);
  // 1) 精算の一覧（新しいもの＋状態が変わりうる直近分を取り直す）
  const known = Object.values(f.statements).map((s) => s.time).filter(Boolean);
  const ge = known.length ? Math.max(startTs, Math.max(...known) - 10 * 86400) : startTs;
  let token = "";
  do {
    const q = { statement_time_ge: String(ge), statement_time_lt: String(now + 86400), page_size: "100", sort_field: "statement_time", sort_order: "ASC" };
    if (token) q.page_token = token;
    const j = await callTT({ path: "/finance/202309/statements", method: "GET", query: q, env, shopCipher }); calls++;
    if (!j || j.code !== 0) { errors.push("statements: " + ((j && j.message) || "失敗")); break; }
    for (const s of (j.data || {}).statements || []) {
      const old = f.statements[s.id] || {};
      f.statements[s.id] = { id: s.id, time: n0(s.statement_time), revenue: n0(s.revenue_amount), fee: n0(s.fee_amount), shipping: n0(s.shipping_cost_amount), adjustment: n0(s.adjustment_amount), settlement: n0(s.settlement_amount), paymentId: s.payment_id || "", paymentStatus: s.payment_status || "", paymentTime: n0(s.payment_time), done: old.done && old.settlement === n0(s.settlement_amount) ? true : false };
    }
    token = (j.data || {}).next_page_token || "";
  } while (token && calls < 5);
  // 2) 振込
  try {
    const j = await callTT({ path: "/finance/202309/payments", method: "GET", query: { create_time_ge: String(startTs), create_time_lt: String(now + 86400), page_size: "100", sort_field: "create_time" }, env, shopCipher }); calls++;
    if (j && j.code === 0) for (const p of (j.data || {}).payments || []) f.payments[p.id] = { id: p.id, created: n0(p.create_time), paid: n0(p.paid_time), amount: n0(p.amount && p.amount.value), status: p.status || "" };
    else errors.push("payments: " + ((j && j.message) || "失敗"));
  } catch (e) { errors.push("payments: " + String(e).slice(0, 100)); }
  // 3) 注文ごとの精算明細（まだ取り込んでいない精算から順に）
  const todo = Object.values(f.statements).filter((s) => !s.done).sort((a, b) => a.time - b.time);
  for (const s of todo) {
    if (calls >= budget) break;
    let tk = s.cursor || ""; let ok = true;
    do {
      const q = { page_size: "100", sort_field: "order_create_time", sort_order: "ASC" };
      if (tk) q.page_token = tk;
      const j = await callTT({ path: `/finance/202501/statements/${s.id}/statement_transactions`, method: "GET", query: q, env, shopCipher }); calls++;
      if (!j || j.code !== 0) { errors.push("transactions " + s.id + ": " + ((j && j.message) || "失敗")); ok = false; break; }
      for (const t of (j.data || {}).transactions || []) {
        const oid = String(t.order_id || ""); if (!oid) continue;
        const rec = f.txns[oid] || (f.txns[oid] = { created: n0(t.order_create_time), items: {} });
        rec.items[t.id] = { st: s.id, type: t.type || "", revenue: n0(t.revenue_amount), fee: n0(t.fee_tax_amount), shipping: n0(t.shipping_cost_amount), adjustment: n0(t.adjustment_amount), settlement: n0(t.settlement_amount) };
      }
      tk = (j.data || {}).next_page_token || "";
      s.cursor = tk;
    } while (tk && calls < budget);
    if (ok && !tk) { s.done = true; delete s.cursor; }
  }
  f.lastSync = Date.now(); f.lastErrors = errors;
  await saveFinance(f);
  const pending = Object.values(f.statements).filter((s) => !s.done).length;
  return { ok: errors.length === 0, calls, statements: Object.keys(f.statements).length, pending, orders: Object.keys(f.txns).length, errors };
}
// 月ごとのすり合わせ：注文を作成した月で、ツールの売上と精算の売上（revenue）を注文単位で比べる
function reconcileMonth(allOrders, refunds, f, month) {
  const rows = []; let tool = 0, settledRev = 0, fee = 0, ship = 0, adj = 0, settle = 0, unsettled = 0, unsettledAmt = 0, matched = 0;
  const seen = new Set();
  for (const o of allOrders) {
    if (jstMonthOf(o.create_time) !== month) continue;
    const st = o.status || o.order_status || "";
    const tx = f.txns[String(o.id)];
    const net = EXCLUDE.has(st) ? 0 : Math.max(0, sellerAmount(o) - refundDeduction(o, refunds[o.id] || 0));
    tool += net;
    if (!tx) { if (net > 0) { unsettled++; unsettledAmt += net; } continue; }
    seen.add(String(o.id));
    const items = Object.values(tx.items);
    const r = items.reduce((a, x) => a + x.revenue, 0);
    settledRev += r; fee += items.reduce((a, x) => a + x.fee, 0); ship += items.reduce((a, x) => a + x.shipping, 0); adj += items.reduce((a, x) => a + x.adjustment, 0); settle += items.reduce((a, x) => a + x.settlement, 0);
    if (Math.abs(Math.round(net) - Math.round(r)) <= 1) matched++;
    else rows.push({ orderId: String(o.id), status: st, tool: Math.round(net), settled: Math.round(r), diff: Math.round(net - r) });
  }
  rows.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  return { month, toolSales: Math.round(tool), settledRevenue: Math.round(settledRev), fees: Math.round(fee), shipping: Math.round(ship), adjustments: Math.round(adj), settlement: Math.round(settle), matchedOrders: matched, mismatches: rows.slice(0, 50), mismatchCount: rows.length, unsettledOrders: unsettled, unsettledAmount: Math.round(unsettledAmt) };
}
function paymentsByMonth(f) {
  const m = {};
  for (const p of Object.values(f.payments)) { if (!p.paid) continue; const k = jstMonthOf(p.paid); m[k] = (m[k] || 0) + p.amount; }
  return m;
}

// ===== 自動点検（毎晩の定期処理の最後に実行） =====
// 各データが止まっていないか・数字が合っているかを確認し、直せるものはその場で直す。結果はKVに保存し、画面と /api/health に出す。
const HEALTH_PATH = "tts-health.json";
async function loadHealth() { try { const { get } = await import("../lib/blob.js"); const r = await get(HEALTH_PATH); if (!r || !r.stream) return null; return JSON.parse(await new Response(r.stream).text()); } catch (e) { return null; } }
async function runHealthCheck(env, shop, allOrders) {
  const checks = [];
  const add = (key, label, status, msg, extra) => checks.push({ key, label, status, msg, ...(extra || {}) });
  const nowS = Date.now() / 1000;
  const days = (ms) => (Date.now() - ms) / 86400000;
  // 1) TikTokの認証
  try {
    await loadTokenStateFromBlob(true);
    const rx = tokenState && tokenState.refreshExp ? (tokenState.refreshExp - Date.now()) / 86400000 : null;
    if (!tokenState || !tokenState.access) add("token", "TikTok連携", "ng", "認証情報が読めません。再連携が必要です（/api/auth）");
    else if (rx != null && rx < 14) add("token", "TikTok連携", rx < 3 ? "ng" : "warn", `TikTok連携の期限まであと${Math.max(0, Math.floor(rx))}日。期限が切れる前に、セラーセンターで再連携（/api/auth）が必要です`, { action: "人の作業：再連携" });
    else add("token", "TikTok連携", "ok", rx != null ? `正常（連携の期限まで${Math.floor(rx)}日）` : "正常（自動更新）");
  } catch (e) { add("token", "TikTok連携", "ng", String(e).slice(0, 120)); }
  // 2) 注文の取得
  const newest = allOrders.reduce((m, o) => Math.max(m, Number(o.create_time) || 0), 0);
  const ageH = newest ? (nowS - newest) / 3600 : null;
  if (!allOrders.length) add("orders", "注文データ", "ng", "注文を1件も取得できていません");
  else if (ageH > 72) add("orders", "注文データ", "warn", `最新の注文が${Math.floor(ageH / 24)}日前です（販売が止まっているか、取得が止まっている可能性）`);
  else add("orders", "注文データ", "ok", `正常（${allOrders.length.toLocaleString()}件・最新の注文は${Math.floor(ageH)}時間前）`);
  // 3) 返品・返金
  let rf = { byOrder: {} };
  try { rf = await getRefundsByOrder(env, shop.cipher); add("refunds", "返品・返金データ", rf.error ? "ng" : "ok", rf.error ? "取得に失敗：" + String(rf.error).slice(0, 100) : `正常（返金完了${rf.completed}件）`); }
  catch (e) { add("refunds", "返品・返金データ", "ng", String(e).slice(0, 100)); }
  // 4) 履歴スナップショット
  const si = lastSnapInfo || {};
  if (si.builtAt && days(si.builtAt) <= 3 && !si.schemaStale) add("snapshot", "履歴スナップショット", "ok", `正常（${Math.floor(days(si.builtAt))}日前に更新）`);
  else add("snapshot", "履歴スナップショット", "warn", `最終更新が${si.builtAt ? Math.floor(days(si.builtAt)) + "日前" : "不明"}${si.schemaStale ? "・データ形式が古い" : ""}（次回の自動処理で更新）`);
  // 5) 月次の締め（確定日を過ぎた月が締まっているか。締まっていなければその場で締める）
  try {
    let arch = await loadArchive();
    const months = [...new Set(allOrders.map((o) => jstMonthOf(o.create_time)))].sort();
    const due = (m) => { const [y, mo] = m.split("-").map(Number); return nowS >= Date.UTC(y, mo, 1) / 1000 - 9 * 3600 + (CLOSE_AFTER_DAYS - 1) * 86400; };
    let missing = months.slice(1).filter((m) => due(m) && !arch.months[m]);
    let fixed = false;
    if (missing.length && !rf.error) { await closeMonths(allOrders, rf.byOrder); archiveMem = null; arch = await loadArchive(); missing = missing.filter((m) => !arch.months[m]); fixed = true; }
    add("close", "月次の締め", missing.length ? "ng" : "ok", missing.length ? `締められていない月：${missing.join("、")}` : `正常（締め済み${Object.keys(arch.months).length}か月）${fixed ? "・自動で締め直しました" : ""}`, fixed ? { fixed: true } : null);
  } catch (e) { add("close", "月次の締め", "ng", String(e).slice(0, 100)); }
  // 6) 売上の計算の整合（明細の合計＝売上）
  try {
    const cur = jstMonthOf(nowS);
    const prev = new Date(Date.UTC(Number(cur.slice(0, 4)), Number(cur.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
    const bad = [cur, prev].map((m) => ({ m, r: salesLines(allOrders, rf, m) })).filter((x) => Math.abs(x.r.diff) > 1);
    add("consistency", "売上の計算", bad.length ? "warn" : "ok", bad.length ? bad.map((x) => `${x.m}：明細と売上に${x.r.diff}円の差`).join("／") : "正常（明細の合計と売上が一致）");
  } catch (e) { add("consistency", "売上の計算", "warn", String(e).slice(0, 100)); }
  // 7) 精算（振込）とのすり合わせ
  try {
    const f = await loadFinance();
    if (!f.lastSync || days(f.lastSync) > 2) add("finance", "精算データ", "warn", `最終取り込み：${f.lastSync ? Math.floor(days(f.lastSync)) + "日前" : "未実行"}`);
    else {
      const cur = jstMonthOf(nowS);
      const prev = new Date(Date.UTC(Number(cur.slice(0, 4)), Number(cur.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
      const r = reconcileMonth(allOrders, rf.byOrder || {}, f, prev);
      const pend = Object.values(f.statements).filter((s) => !s.done).length;
      const st = (f.lastErrors || []).length ? "warn" : "ok";
      add("finance", "精算データ", st, `${prev}：精算済み${r.matchedOrders}件が一致、差あり${r.mismatchCount}件、未精算${r.unsettledOrders}件${pend ? `（取り込み待ちの精算${pend}件）` : ""}${(f.lastErrors || []).length ? "・エラー：" + f.lastErrors[0].slice(0, 80) : ""}`);
    }
  } catch (e) { add("finance", "精算データ", "warn", String(e).slice(0, 100)); }
  // 8) LIVE配信データの収集（Macの毎朝の収集スクリプト）
  try {
    const sess = await loadLiveSessions();
    const lastSess = Object.values(sess || {}).map((s) => s.date || "").sort().pop() || "";
    const lastRoom = allOrders.filter((o) => (o.line_items || []).some((li) => li.room_id)).reduce((m, o) => Math.max(m, Number(o.create_time) || 0), 0);
    const lastRoomDate = lastRoom ? new Date((lastRoom + 9 * 3600) * 1000).toISOString().slice(0, 10) : "";
    const lag = lastSess && lastRoomDate ? (Date.parse(lastRoomDate) - Date.parse(lastSess)) / 86400000 : null;
    if (!lastSess) add("live", "LIVE配信データの収集", "warn", "配信データがありません（Macの収集スクリプトが止まっている可能性）", { action: "Macを起動" });
    else if (lag != null && lag > 3) add("live", "LIVE配信データの収集", "warn", `最新の配信データが${lastSess}で止まっています（注文上は${lastRoomDate}にも配信あり）。Macの収集スクリプト（毎朝9時）が動いていない可能性`, { action: "Macを起動" });
    else add("live", "LIVE配信データの収集", "ok", `正常（最新の配信データ：${lastSess}）`);
  } catch (e) { add("live", "LIVE配信データの収集", "warn", String(e).slice(0, 100)); }
  // 9) 原価（在庫管理シートからの自動送信）
  try {
    const { get } = await import("../lib/blob.js");
    const r = await get("sheet-inventory.json");
    let rec = null; if (r && r.stream) { try { rec = JSON.parse(await new Response(r.stream).text()); } catch (e) {} }
    const at = rec && (rec.receivedAt || rec.updatedAt);
    if (!at) add("cost", "原価（在庫管理シート）", "warn", "シートからの受信記録がありません");
    else if (days(Date.parse(at)) > 2) add("cost", "原価（在庫管理シート）", "warn", `最終受信が${Math.floor(days(Date.parse(at)))}日前（シートの自動送信が止まっている可能性）`);
    else add("cost", "原価（在庫管理シート）", "ok", "正常（1時間ごとに受信）");
  } catch (e) { add("cost", "原価（在庫管理シート）", "warn", String(e).slice(0, 100)); }
  // 10) 送料（月1回の手入力）
  try {
    const ship = await loadShippingMonthly();
    const cur = jstMonthOf(nowS);
    const prev = new Date(Date.UTC(Number(cur.slice(0, 4)), Number(cur.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
    const has = ship && Object.keys(ship).some((k) => k.startsWith(prev));
    add("shipping", "送料（請求書の月次入力）", has ? "ok" : "warn", has ? `${prev}分は入力済み` : `${prev}分の送料が未入力です（エンコントロの請求書から入力すると粗利が正確になります）`, has ? null : { action: "人の作業：送料入力" });
  } catch (e) { add("shipping", "送料（請求書の月次入力）", "warn", String(e).slice(0, 100)); }
  const rank = { ok: 0, warn: 1, ng: 2 };
  const overall = checks.reduce((m, c) => (rank[c.status] > rank[m] ? c.status : m), "ok");
  const reminders = [
    { key: "slack", text: "毎週の速報値をSlackへ自動送信する設定（保留中）。始めるときは「速報Slack OK」とClaudeに伝える" },
    { key: "tokutoku", text: "トクトク日程の週次チェック（Coworkの「Scheduled」に登録が必要）。日程が変わったら「トクトクの日程を更新して」とClaudeに伝える" },
  ];
  const h = { at: Date.now(), overall, checks, reminders };
  try { const { put } = await import("../lib/blob.js"); await put(HEALTH_PATH, JSON.stringify(h)); } catch (e) {}
  return h;
}

// ===== AIに聞く（Claude API） =====
const ASK_MODEL_DEFAULT = "claude-sonnet-5-5";
const ASK_SYSTEM = `あなたは株式会社HarboRのEC事業「PeaK TOKYO」（TikTok Shopで婦人服を販売、LIVE配信と動画が主な販路）の売上分析アシスタントです。
ユーザーは事業の責任者です。渡されたダッシュボードのデータ（JSON）だけを根拠に、日本語で答えてください。

【売上の定義（このツールが正）】
売上＝商品の割引後の金額（お客様負担）＋TikTok負担の商品割引。送料は含めない。キャンセル・未払いは除外。返品された商品はその明細の売上をまるごと引く。

【答え方】
- 結論を最初に1〜2行で書く。その後に根拠の数字と、具体的な打ち手を番号付きで書く。
- 数字は必ずデータから引用し、どの項目の数字かがわかるように書く。データにない数字を作らない。推測するときは「推測」と明記する。
- データで答えられない質問は、何のデータがあれば答えられるかを書く。
- 金額は「1,234,567円」の形。前置きや締めの挨拶は書かない。
- 見出しは「■」、箇条書きは「・」か「1.」を使い、Markdownの記号（**や#）は使わない。全体で800字程度までに収める。
- データの「months」は月ごとの集計（今月は途中）、「period」と「totals」「topProducts」は画面で選んでいる期間、「monthly」は全期間の月別推移、「cohort」はリピート分析、「forecast」は今月の着地予想、「liveVsOther」は注文の配信IDで判定した配信中の購入（live）と配信IDなし（other）、「offLive」は配信IDなしの購入の時間・購入者・商品の内訳、「channelGmv」はTikTok分析のGMV内訳（direct=その場で購入した分のみ、attributed=直接＋間接でセラーセンターの画面と同じ。attributedはLIVE＋動画＋商品カード＝GMV全体で、1注文を最後に商品リンクを押したコンテンツに計上。間接＝コンテンツで商品を押しあとで購入）。`;
async function askClaude(body) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { ok: false, error: "Claude APIキーが未設定です（Cloudflare Workers のシークレット ANTHROPIC_API_KEY）" };
  const q = String(body.question || "").slice(0, 4000);
  if (!q) return { ok: false, error: "質問が空です" };
  let ctx = "";
  try { ctx = JSON.stringify(body.context || {}); } catch (e) { ctx = "{}"; }
  if (ctx.length > 120000) ctx = ctx.slice(0, 120000);
  const hist = Array.isArray(body.history) ? body.history.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string").slice(-8) : [];
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const messages = [
    { role: "user", content: `今日は${today}です。ダッシュボードのデータ：\n${ctx}` },
    { role: "assistant", content: "データを受け取りました。質問をどうぞ。" },
    ...hist.map((m) => ({ role: m.role, content: m.content.slice(0, 8000) })),
    { role: "user", content: q },
  ];
  const model = process.env.ANTHROPIC_MODEL || ASK_MODEL_DEFAULT;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: 12000, system: ASK_SYSTEM, messages }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, error: `Claude API ${r.status}: ${(j.error && j.error.message) || "エラー"}` };
  const answer = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
  return { ok: true, answer, model: j.model || model, usage: j.usage || null };
}

// ===== 事業部シート用の月次明細 =====
// 列は売上管理シート「R8 随時売上」に合わせる：返品／日付／購入者／ブランド／商品名／サイズ／色／注文数／金額(税込)／TikTok負担／仕入れ価格／値引き
//   金額(税込)＝商品の割引後の金額（お客様負担分）、TikTok負担＝TikTok負担の商品割引、値引き＝セラー負担の割引
//   キャンセル・未払いの注文と、返品された明細は載せない（ツールの売上と同じ）
function salesLines(allOrders, rf, month) {
  const refunds = (rf && rf.byOrder) || {};
  const rows = [], unpaid = [];
  let total = 0, check = 0, orders = 0, returnedLines = 0, approx = 0;
  for (const o of allOrders) {
    if (jstMonthOf(o.create_time) !== month) continue;
    const st = o.status || o.order_status || "";
    if (st === "UNPAID") { unpaid.push({ id: o.id, amount: Math.round(sellerAmount(o)) }); continue; }
    if (EXCLUDE.has(st)) continue;
    const net = Math.max(0, sellerAmount(o) - refundDeduction(o, refunds[o.id] || 0));
    check += net;
    if (net <= 0) continue;
    orders++;
    const ret = new Set(returnedLineIds(o).map(String));
    const lis = (o.line_items || []).filter((li) => { const r = ret.has(String(li.id || "")); if (r) returnedLines++; return !r; });
    // 明細ごとの金額。明細の割引額が取れない注文は、注文のネット売上を支払額の比で配る
    const exact = lis.length && lis.every((li) => li.original_price != null && li.platform_discount != null);
    const wSum = lis.reduce((a, li) => a + (Number(li.sale_price) || 0), 0);
    const date = new Date(((Number(o.create_time) || 0) + 9 * 3600) * 1000).toISOString().slice(0, 10).replace(/-/g, "/");
    const groups = new Map();
    for (const li of lis) {
      const key = (li.sku_id || li.product_name) + "|" + (li.sku_name || "");
      const g = groups.get(key) || { product: li.product_name || "", variation: li.sku_name || "", qty: 0, amount: 0, tt: 0, seller: 0 };
      g.qty += 1;
      if (exact) {
        g.amount += numF(li.original_price) - numF(li.seller_discount) - numF(li.platform_discount);
        g.tt += numF(li.platform_discount); g.seller += numF(li.seller_discount);
      } else {
        const share = wSum > 0 ? (Number(li.sale_price) || 0) / wSum : 1 / lis.length;
        const paidShare = net * share * (productPaid(o) / (sellerAmount(o) || 1));
        g.amount += paidShare; g.tt += net * share - paidShare;
      }
      groups.set(key, g);
    }
    if (!exact) approx++;
    // TikTok負担の注文クーポンは、明細の割引に按分されている。事業部シート（CSV）ではSKU割引に含めないので、金額(税込)側へ戻す
    let voucher = exact ? orderVoucher(o) : 0;
    if (voucher > 0) {
      const gs = [...groups.values()].sort((x, y) => y.tt - x.tt);
      for (const g of gs) { const m = Math.min(voucher, g.tt); g.tt -= m; g.amount += m; voucher -= m; if (voucher <= 0) break; }
    }
    let orderSum = 0;
    for (const g of groups.values()) {
      const amount = Math.round(g.amount), tt = Math.round(g.tt);
      orderSum += amount + tt;
      rows.push({ returned: "FALSE", date, buyer: o.buyer_name || "", brand: "", product: g.product, size: "", color: g.variation, qty: g.qty, amount, tt, cost: "", sellerDiscount: Math.round(g.seller), orderId: String(o.id) });
    }
    total += orderSum;
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const [y, mo] = month.split("-").map(Number);
  const closeDate = new Date(Date.UTC(y, mo, 1) + (CLOSE_AFTER_DAYS - 1) * 86400000).toISOString().slice(0, 10);
  return {
    ok: true, month, rows,
    total, toolSales: Math.round(check), diff: total - Math.round(check), orders, returnedLines, approxOrders: approx,
    unpaid: { count: unpaid.length, amount: unpaid.reduce((a, x) => a + x.amount, 0) },
    closeDate, refundError: (rf && rf.error) || null,
    generatedAt: new Date().toISOString(),
  };
}

// ===== 日次配信時間（Blob・HarboRボット/手動から追記） =====
const LIVE_DAILY_PATH = "tts-live-daily.json";
let liveDailyMem = null;
let RUNTIME_LIVE_DAILY = {}; // handlerがaggregate前にセット
async function loadLiveDaily() {
  if (liveDailyMem && Date.now() - liveDailyMem._ts < 5 * 60 * 1000) return liveDailyMem.daily;
  if (!blobConfigured()) return {};
  try {
    const { get } = await import("../lib/blob.js");
    const res = await get(LIVE_DAILY_PATH, { access: "private" });
    if (!res || res.statusCode !== 200 || !res.stream) { liveDailyMem = { daily: {}, _ts: Date.now() }; return {}; }
    const j = JSON.parse(await new Response(res.stream).text());
    liveDailyMem = { daily: j.daily || {}, _ts: Date.now() };
    return liveDailyMem.daily;
  } catch (e) { return {}; }
}
async function saveLiveDaily(date, rec) {
  let cur = {}; try { cur = await loadLiveDaily(); } catch (e) {}
  const daily = { ...cur, [date]: rec };
  const { put } = await import("../lib/blob.js");
  await put(LIVE_DAILY_PATH, JSON.stringify({ updated: Date.now(), daily }), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  liveDailyMem = { daily, _ts: Date.now() };
  return Object.keys(daily).length;
}
// ===== LIVEセッション（配信1回ごと・Blob） =====
// TikTokの公式APIは「自社のLIVE一覧」を返せない（shop_lives/performance が内部エラー36009003）ため、
// 毎日のスケジュールタスクがSeller Centerの画面から live_id・開始終了時刻・紹介時間(ピン留め)を読み取り、
// /api/live_ingest 経由でここに蓄積する。live_idさえ分かれば、商品別実績と分単位実績は公式APIで取れる。
const LIVE_SESSIONS_PATH = "tts-live-sessions.json";
let liveSessionsMem = null;
async function loadLiveSessions() {
  if (liveSessionsMem && Date.now() - liveSessionsMem._ts < 5 * 60 * 1000) return liveSessionsMem.sessions;
  if (!blobConfigured()) return {};
  try {
    const { get } = await import("../lib/blob.js");
    const res = await get(LIVE_SESSIONS_PATH, { access: "private" });
    if (!res || res.statusCode !== 200 || !res.stream) { liveSessionsMem = { sessions: {}, _ts: Date.now() }; return {}; }
    const j = JSON.parse(await new Response(res.stream).text());
    liveSessionsMem = { sessions: j.sessions || {}, _ts: Date.now() };
    return liveSessionsMem.sessions;
  } catch (e) { return {}; }
}
// recs = [{ liveId, date, startTime, endTime, durationSec, viewers, impressions, gmv, units, pins:[{from,to,minutes,productName,productId,gmv,impressions}] }, ...]
// liveId をキーに上書き保存（同じ配信を再収集したら最新で置き換わる）。
async function saveLiveSessions(recs) {
  let cur = {}; try { cur = await loadLiveSessions(); } catch (e) {}
  const sessions = { ...cur };
  let saved = 0;
  for (const r of recs || []) {
    const id = String((r && r.liveId) || "").trim();
    if (!/^\d+$/.test(id)) continue;
    sessions[id] = {
      liveId: id,
      date: String(r.date || "").slice(0, 10),
      startTime: String(r.startTime || ""),
      endTime: String(r.endTime || ""),
      durationSec: Math.max(0, Math.round(Number(r.durationSec) || 0)),
      viewers: Math.round(Number(r.viewers) || 0),
      impressions: Math.round(Number(r.impressions) || 0),
      gmv: Math.round(Number(r.gmv) || 0),
      units: Math.round(Number(r.units) || 0),
      pins: Array.isArray(r.pins) ? r.pins.slice(0, 200).map((p) => ({
        from: String(p.from || ""), to: String(p.to || ""),
        minutes: Math.max(0, Math.round(Number(p.minutes) || 0)),
        productName: String(p.productName || ""), productId: String(p.productId || ""),
        gmv: Math.round(Number(p.gmv) || 0), impressions: Math.round(Number(p.impressions) || 0),
      })) : [],
      updatedAt: Date.now(),
    };
    saved++;
  }
  const { put } = await import("../lib/blob.js");
  await put(LIVE_SESSIONS_PATH, JSON.stringify({ updated: Date.now(), sessions }), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  liveSessionsMem = { sessions, _ts: Date.now() };
  return { saved, total: Object.keys(sessions).length };
}

// ===== LIVE明細キャッシュ（Blob） =====
// 1配信あたり商品別＋分単位で数回のAPI呼び出しが必要で、35配信だと2分以上かかりVercelのタイムアウトに当たる。
// 終了した配信の実績は基本的に変わらないため、liveIdごとに結果をキャッシュして2回目以降は即返す。
const LIVE_CACHE_PATH = "tts-live-detail-cache.json";
let liveCacheMem = null;
async function loadLiveCache() {
  if (liveCacheMem && Date.now() - liveCacheMem._ts < 5 * 60 * 1000) return liveCacheMem.items;
  if (!blobConfigured()) return {};
  try {
    const { get } = await import("../lib/blob.js");
    const res = await get(LIVE_CACHE_PATH, { access: "private" });
    if (!res || res.statusCode !== 200 || !res.stream) { liveCacheMem = { items: {}, _ts: Date.now() }; return {}; }
    const j = JSON.parse(await new Response(res.stream).text());
    liveCacheMem = { items: j.items || {}, _ts: Date.now() };
    return liveCacheMem.items;
  } catch (e) { return {}; }
}
async function saveLiveCache(items) {
  const { put } = await import("../lib/blob.js");
  await put(LIVE_CACHE_PATH, JSON.stringify({ updated: Date.now(), items }), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  liveCacheMem = { items, _ts: Date.now() };
  return Object.keys(items).length;
}

// 一括保存: recMap = { "YYYY-MM-DD": {sec,hms,liveCount}, ... }。replaceMonth("YYYY-MM")指定でその月の既存を消してから入れる（誤データの入れ替え用）。
async function saveLiveDailyBulk(recMap, replaceMonth) {
  let cur = {}; try { cur = await loadLiveDaily(); } catch (e) {}
  const daily = { ...cur };
  if (replaceMonth) { for (const k of Object.keys(daily)) { if (k.slice(0, 7) === replaceMonth) delete daily[k]; } }
  for (const d of Object.keys(recMap || {})) daily[d] = recMap[d];
  const { put } = await import("../lib/blob.js");
  await put(LIVE_DAILY_PATH, JSON.stringify({ updated: Date.now(), daily }), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  liveDailyMem = { daily, _ts: Date.now() };
  return Object.keys(daily).length;
}

// ===== 送料コスト（エンコントロ請求書・月次手入力） =====
// 請求書には月合計しか書かれていない前提: 管理費(固定費)・発送手数料(変動費)・配送料(変動費)。
// 変動費は「その月のTikTok有効注文数」で割って1件あたり単価にし、選択期間内の注文数ぶんを計上する。
// 固定費(管理費)は月額をその月の日数で割り、選択期間がその月にかかっている日数ぶんを日割り計上する。
const SHIP_PATH = "tts-shipping-monthly.json";
let shipMonthlyMem = null;
async function loadShippingMonthly() {
  if (shipMonthlyMem && Date.now() - shipMonthlyMem._ts < 5 * 60 * 1000) return shipMonthlyMem.monthly;
  if (!blobConfigured()) return {};
  try {
    const { get } = await import("../lib/blob.js");
    const res = await get(SHIP_PATH, { access: "private" });
    if (!res || res.statusCode !== 200 || !res.stream) { shipMonthlyMem = { monthly: {}, _ts: Date.now() }; return {}; }
    const j = JSON.parse(await new Response(res.stream).text());
    shipMonthlyMem = { monthly: j.monthly || {}, _ts: Date.now() };
    return shipMonthlyMem.monthly;
  } catch (e) { return {}; }
}
async function saveShippingMonthly(month, rec) {
  let cur = {}; try { cur = await loadShippingMonthly(); } catch (e) {}
  const monthly = { ...cur, [month]: rec };
  const { put } = await import("../lib/blob.js");
  await put(SHIP_PATH, JSON.stringify({ updated: Date.now(), monthly }), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  shipMonthlyMem = { monthly, _ts: Date.now() };
  return monthly;
}
async function deleteShippingMonthly(month) {
  let cur = {}; try { cur = await loadShippingMonthly(); } catch (e) {}
  const monthly = { ...cur };
  delete monthly[month];
  const { put } = await import("../lib/blob.js");
  await put(SHIP_PATH, JSON.stringify({ updated: Date.now(), monthly }), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  shipMonthlyMem = { monthly, _ts: Date.now() };
  return monthly;
}
// 選択期間(sinceStr〜untilStr, 両端含む)の送料コストを、月次請求書データから按分して算出する。
// allOrders は取得済み全期間の注文（キャンセル/未払い除く有効注文で、月の全体注文数=変動費の分母を出す）。
function computeShippingCost(allOrders, sinceStr, untilStr, monthly) {
  if (!monthly || !Object.keys(monthly).length) return null;
  const EXC = new Set(["CANCELLED", "UNPAID"]);
  // 月ごとの「全期間」有効注文数（変動費レートの分母。選択期間に関わらずその月まるごと）
  const monthOrderCountAll = {};
  for (const o of allOrders) {
    const st = o.status || o.order_status || "";
    if (EXC.has(st)) continue;
    const t = jst(o.create_time);
    const mk = t.date.slice(0, 7);
    monthOrderCountAll[mk] = (monthOrderCountAll[mk] || 0) + 1;
  }
  // 選択期間内、日ごとの月キー集計（固定費の日割り用）
  const selDaysByMonth = {};
  {
    let d = new Date(sinceStr + "T00:00:00Z");
    const end = new Date(untilStr + "T00:00:00Z");
    let guard = 0;
    while (d.getTime() <= end.getTime() && guard < 3660) {
      const dk = d.toISOString().slice(0, 10);
      const mk = dk.slice(0, 7);
      selDaysByMonth[mk] = (selDaysByMonth[mk] || 0) + 1;
      d = new Date(d.getTime() + 86400000);
      guard += 1;
    }
  }
  // 選択期間内、月ごとの有効注文数（変動費の按分先）
  const selOrdersByMonth = {};
  for (const o of allOrders) {
    const st = o.status || o.order_status || "";
    if (EXC.has(st)) continue;
    const t = jst(o.create_time);
    if (t.date < sinceStr || t.date > untilStr) continue;
    const mk = t.date.slice(0, 7);
    selOrdersByMonth[mk] = (selOrdersByMonth[mk] || 0) + 1;
  }
  const daysInMonth = (mk) => { const [y, m] = mk.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
  let management = 0, variable = 0; const detail = [];
  const monthsInvolved = new Set([...Object.keys(selDaysByMonth), ...Object.keys(selOrdersByMonth)]);
  for (const mk of monthsInvolved) {
    const inv = monthly[mk]; if (!inv) continue;
    const totalOrdersM = monthOrderCountAll[mk] || 0;
    const perOrderRate = totalOrdersM > 0 ? (numF(inv.shippingFee) + numF(inv.deliveryFee)) / totalOrdersM : 0;
    const ordersSel = selOrdersByMonth[mk] || 0;
    const varAmt = perOrderRate * ordersSel;
    const daysSel = selDaysByMonth[mk] || 0;
    const dim = daysInMonth(mk) || 30;
    const mgmtAmt = (numF(inv.managementFee) / dim) * daysSel;
    management += mgmtAmt; variable += varAmt;
    detail.push({
      month: mk, managementFee: numF(inv.managementFee), shippingFee: numF(inv.shippingFee), deliveryFee: numF(inv.deliveryFee),
      totalOrdersM, perOrderRate: Math.round(perOrderRate), ordersSel, daysSel, daysInMonth: dim,
      mgmtAmt: Math.round(mgmtAmt), varAmt: Math.round(varAmt),
    });
  }
  if (!detail.length) return null;
  detail.sort((a, b) => (a.month < b.month ? -1 : 1));
  return { total: Math.round(management + variable), management: Math.round(management), variable: Math.round(variable), detail };
}

// ===== 月次配信時間（harbor-ranking data.json から自動取得・手作業ゼロ） =====
const BARBIE_ID = "7578682500742922257";
const RANKING_URL = process.env.RANKING_URL || "https://harbor-ranking.harbor-live.workers.dev/data.json";
let liveMonthlyMem = null;
let RUNTIME_LIVE_MONTHLY = {};
function hmsToSecQ(s) {
  const m = String(s || "").match(/(?:(\d+)\s*時間)?\s*(?:(\d+)\s*分)?\s*(?:(\d+)\s*秒)?/);
  if (!m) return 0;
  return (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
}
async function fetchBarbieFromRanking() {
  if (liveMonthlyMem && Date.now() - liveMonthlyMem._ts < 6 * 3600 * 1000) return liveMonthlyMem.val;
  try {
    const r = await fetchWithTimeout(RANKING_URL, { headers: { accept: "application/json" } }, 4000);
    if (!r.ok) throw new Error("ranking HTTP " + r.status);
    const d = await r.json();
    const months = (d && d.months) || {};
    const monthly = {};
    for (const mk of Object.keys(months)) {
      const livers = (months[mk] && months[mk].livers) || [];
      const lv = livers.find((x) => String(x.id) === BARBIE_ID);
      if (lv) monthly[mk] = { sec: hmsToSecQ(lv.liveHours), hms: String(lv.liveHours || ""), liveCount: Number(lv.liveCount || 0) || 0 };
    }
    // 日次: data.json の barbieDaily（ボットが追記）または daily[BARBIE_ID]
    const bd = (d && (d.barbieDaily || (d.daily && d.daily[BARBIE_ID]))) || {};
    const daily = {};
    for (const dk of Object.keys(bd)) {
      const v = bd[dk] || {};
      const sec = (typeof v.sec === "number") ? v.sec : hmsToSecQ(v.hms);
      daily[dk] = { sec, liveCount: Number(v.liveCount || 0) || 0, hms: v.hms || "" };
    }
    const val = { monthly, daily };
    liveMonthlyMem = { val, _ts: Date.now() };
    return val;
  } catch (e) { return liveMonthlyMem ? liveMonthlyMem.val : { monthly: {}, daily: {} }; }
}

async function getAllOrders(env, shopCipher) {
  const now = Math.floor(Date.now() / 1000);
  const lt = now + 24 * 3600;
  if (orderCache && orderCache.key === shopCipher && Date.now() - orderCache.ts < ORDER_TTL_MS) {
    lastSnapInfo = orderCache.snapInfo; return orderCache.orders;
  }
  const snap = await loadSnapshot();
  const schemaStale = !!(snap && snap.orders && snap.orders.length && (Number(snap.schemaVersion) || 1) < SNAPSHOT_SCHEMA);
  let base = [], geLive, coldInit = false;
  if (snap && snap.orders && snap.orders.length) {
    base = snap.orders;
    geLive = snap.cutoffTs - SNAPSHOT_OVERLAP_DAYS * 24 * 3600;
  } else {
    // H-1: 初回（スナップショット不在）はフル400日ではなく直近COLD_INIT_DAYSだけ取得して即表示。
    //      全期間は snapBar の「履歴を更新」→ /api/snapshot で後追い構築する。
    geLive = now - COLD_INIT_DAYS * 24 * 3600;
    coldInit = true;
  }
  // 直近は常に再取得してスナップショットを最新項目（TT負担クーポン等）で上書きする。
  // 当月＋αを必ずカバーし、古いスナップショットに platform_discount が無くても正しく集計できるようにする。
  const refreshFrom = now - REFRESH_MIN_DAYS * 24 * 3600;
  if (geLive > refreshFrom) geLive = refreshFrom;
  const liveRaw = await fetchOrders(env, shopCipher, geLive, lt);
  const live = liveRaw.map(trimOrder);
  const map = new Map();
  for (const o of base) map.set(o.id, o);
  for (const o of live) map.set(o.id, o); // 直近が優先（最新ステータス反映）
  let orders = [...map.values()];
  // 締め済みの月は確定データを正とする（APIやスナップショット側の値では上書きしない）。
  // これで400日を過ぎてAPIから消えた月も、ダッシュボードに残り続ける。
  const arch = await loadArchive();
  const archivedMonths = new Set(Object.keys(arch.months));
  if (archivedMonths.size) orders = orders.filter((o) => !archivedMonths.has(jstMonthOf(o.create_time))).concat(arch.orders);
  // 自動ロール: スナップショットがあり基準日が6時間以上前なら、合体結果を保存して基準日を今に前進
  // （次回は前回開いた時からの差分≒1日分だけ取得すればよくなり高速化）
  if (snap && snap.orders && snap.orders.length && (now - snap.cutoffTs) > ROLL_THRESHOLD_SEC) {
    try {
      const keepFrom = now - LOOKBACK_DAYS * 24 * 3600;
      const trimmed = orders.filter((o) => (Number(o.create_time) || 0) >= keepFrom && !archivedMonths.has(jstMonthOf(o.create_time)));
      // 締め前の月の注文がすべて今回の取り直し範囲に入っていれば、スナップショット全体が最新になったので更新日時も進める
      //（それより古い月は「月次の締め」の確定データが正なので、400日分を取り直す必要はない）
      const oldest = trimmed.reduce((m, o) => Math.min(m, Number(o.create_time) || Infinity), Infinity);
      const fullyFresh = oldest >= geLive;
      await saveSnapshotData({ builtAt: fullyFresh ? Date.now() : snap.builtAt, cutoffTs: now, orders: trimmed });
    } catch (e) { /* ロール失敗は無視（次回再試行） */ }
  }
  const snapInfo = {
    configured: blobConfigured(),
    hasSnapshot: !!(snap && snap.orders && snap.orders.length),
    builtAt: snap ? snap.builtAt : null,
    snapshotOrders: base.length,
    liveOrders: live.length,
    schemaVersion: snap ? (Number(snap.schemaVersion) || 1) : null,
    schemaStale,   // H-5: 古い版数のスナップショット（新項目が欠ける期間あり）→ 履歴の更新を促す
    coldInit,      // H-1: 初回の暫定取得（直近のみ）。全期間は履歴更新で構築
  };
  lastSnapInfo = snapInfo;
  orderCache = { key: shopCipher, ts: Date.now(), orders, snapInfo };
  return orders;
}

// ===== TikTok Shop 商品API（実在庫・商品リンク） =====
// /product/202309/products/search で出品中の商品とSKU・在庫を取得。商品権限(scope)が必要。
async function fetchProductsRaw(env, shopCipher) {
  const products = [];
  let pageToken = "";
  for (let i = 0; i < 50; i++) {
    const query = { page_size: "100" };
    if (pageToken) query.page_token = pageToken;
    const bodyObj = { status: "ALL" };
    const j = await callTT({ path: "/product/202309/products/search", method: "POST", query, bodyObj, env, shopCipher });
    if (j.code !== 0) { const e = new Error(j.message || JSON.stringify(j)); e.ttcode = j.code; throw e; }
    const d = j.data || {};
    (d.products || []).forEach((p) => products.push(p));
    pageToken = d.next_page_token || "";
    if (!pageToken) break;
  }
  return products;
}
// 在庫が search で取れない場合に備え、各商品の詳細から在庫を補完（最大N件）。
async function fillInventory(env, shopCipher, list) {
  // H-1: 在庫欠落商品の詳細取得を並列化（従来は最大80件を直列＝数十秒でタイムアウト要因）。
  //      同時実行を絞りつつ、全体の時間予算を超えたら打ち切る（本体表示を優先）。
  const need = list.filter((p) => p.stock == null).slice(0, 80);
  const CONCURRENCY = 6;
  const deadline = Date.now() + 15000; // 在庫補完に使う時間の上限
  let idx = 0;
  async function worker() {
    while (idx < need.length && Date.now() < deadline) {
      const p = need[idx++];
      try {
        const j = await callTT({ path: `/product/202309/products/${p.id}`, method: "GET", env, shopCipher });
        if (j.code === 0 && j.data) {
          const skus = j.data.skus || [];
          let tot = 0; const sk = [];
          for (const s of skus) {
            const q = (s.inventory || []).reduce((a, x) => a + (Number(x.quantity) || 0), 0);
            tot += q; sk.push({ sellerSku: s.seller_sku || "", stock: q });
          }
          p.stock = tot; p.skus = sk;
        }
      } catch (e) { /* 個別失敗は無視 */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, need.length) }, () => worker()));
}
function normProducts(raw) {
  return raw.map((p) => {
    const skus = p.skus || [];
    let stock = null; const sk = [];
    if (skus.length) {
      stock = 0;
      for (const s of skus) {
        const inv = s.inventory || s.stock_infos || [];
        const q = Array.isArray(inv) ? inv.reduce((a, x) => a + (Number(x.quantity ?? x.available_stock ?? 0) || 0), 0) : (Number(s.stock_quantity ?? 0) || 0);
        const pr = s.price || {};
        const price = Number(pr.sale_price ?? pr.tax_exclusive_price ?? pr.amount ?? pr.original_price ?? 0) || 0;
        stock += q; sk.push({ skuId: String(s.id || s.sku_id || ""), sellerSku: s.seller_sku || s.sku_id || "", stock: q, price });
      }
    }
    const img = (p.main_images && p.main_images[0] && (p.main_images[0].thumb_urls || p.main_images[0].urls) || [])[0] || "";
    return {
      id: String(p.id || p.product_id || ""),
      title: p.title || p.product_name || "(無題)",
      status: p.status || p.product_status || "",
      stock, skus: sk, image: img,
      link: p.id ? `https://shop.tiktok.com/view/product/${p.id}` : "",
    };
  });
}
const PROD_TTL_MS = 10 * 60 * 1000;
let prodCache = null;
async function loadProductBlob() {
  if (!blobConfigured()) return null;
  try {
    const { get } = await import("../lib/blob.js");
    const res = await get(PROD_PATH, { access: "private" });
    if (!res || res.statusCode !== 200 || !res.stream) return null;
    return JSON.parse(await new Response(res.stream).text());
  } catch (e) { return null; }
}
async function saveProductBlob(list) {
  try {
    const { put } = await import("../lib/blob.js");
    await put(PROD_PATH, JSON.stringify({ builtAt: Date.now(), products: list }), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
  } catch (e) { /* 保存失敗は無視 */ }
}
async function getAllProducts(env, shopCipher, forceFresh) {
  if (!forceFresh && prodCache && prodCache.key === shopCipher && Date.now() - prodCache.ts < PROD_TTL_MS) return prodCache.val;
  // Blobの商品キャッシュ（1時間）。毎回1000件超の商品取得をしないことで高速化
  if (!forceFresh && blobConfigured()) {
    const pb = await loadProductBlob();
    if (pb && pb.products && (Date.now() - (pb.builtAt || 0)) < PROD_BLOB_TTL_MS) {
      prodCache = { key: shopCipher, ts: Date.now(), val: pb.products };
      return pb.products;
    }
  }
  const raw = await fetchProductsRaw(env, shopCipher);
  const list = normProducts(raw);
  if (list.some((p) => p.stock == null)) await fillInventory(env, shopCipher, list);
  if (blobConfigured()) await saveProductBlob(list);
  prodCache = { key: shopCipher, ts: Date.now(), val: list };
  return list;
}

function jst(unixSec) {
  const d = new Date((Number(unixSec) + 9 * 3600) * 1000);
  return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours(), dow: d.getUTCDay() };
}
function buyerKey(o) { return o.user_id || o.buyer_email || null; }
// 売上の計算（自社売上・返金控除）は lib/sales.js に集約。定義を変えるときは test/sales.test.mjs も更新すること。
// 商品の「上代」合計（値引き前の元の価格＝original_total_product_price）。原価推定の基準をここに揃える。
function originalProductPrice(o) { const p = o.payment || {}; return numF(p.original_total_product_price); }
function listAmount(o) { const p = o.payment || {}; return p.list_total != null ? numF(p.list_total) : originalProductPrice(o); }
function prodName(li) { return li.product_name || li.sku_name || "(商品名なし)"; }
const EXCLUDE = new Set(["CANCELLED", "UNPAID"]);

function aggregate(allOrders, ge, lt, refundByOrder) {
  const refunds = refundByOrder || {};
  // 有効注文を時系列に並べ、バイヤー初回注文時刻と各注文の購入回数(rank)を算出
  const valid = allOrders.filter((o) => !EXCLUDE.has(o.status || o.order_status || ""));
  valid.sort((a, b) => (Number(a.create_time) || 0) - (Number(b.create_time) || 0));
  const firstByBuyer = {}, rankByOrder = {}, seenCnt = {};
  for (const o of valid) {
    const k = buyerKey(o); if (!k) continue;
    const t = Number(o.create_time) || 0;
    if (firstByBuyer[k] === undefined) firstByBuyer[k] = t;
    seenCnt[k] = (seenCnt[k] || 0) + 1;
    rankByOrder[o.id] = seenCnt[k];
  }
  const byProduct = {}, byDay = {}, byHour = {}, byDow = {}, buyers = {}, newProd = {}, repProd = {}, prodCancel = {};
  const periodBuyers = {};
  let sales = 0, count = 0, units = 0, currency = "JPY";
  let cancelledCount = 0, cancelledAmt = 0, cancelledUnits = 0;
  let grossSales = 0, refundedAmt = 0, refundedCount = 0; // 返金済みを売上から差し引く
  const channel = { live: 0, other: 0, unknown: 0, liveOrders: new Set(), rooms: new Set() }; // 注文データ（明細のroom_id）で見たLIVE経由の売上
  let ttFundedTotal = 0; // 売上に含めたTikTok負担クーポンの合計（参考表示用）
  let returnsCount = 0, returnsAmount = 0; // 返品・返金済み（選択期間の注文に紐づくもの）
  const cancelByBuyer = {}; // buyerKey -> {count, amount}
  let cancelNew = 0, cancelExist = 0, cancelNoBuyer = 0; // キャンセル注文の新規/既存内訳(件数)
  let newSales = 0, newOrders = 0, newUnits = 0;
  let repSales = 0, repOrders = 0, repUnits = 0;
  const newOrderAmts = []; // 新規顧客の「1注文ごと」の金額（中央値算出用）
  for (const o of allOrders) {
    const t0 = Number(o.create_time) || 0;
    if (!(t0 >= ge && t0 < lt)) continue;
    const status = o.status || o.order_status || "";
    // 返品・返金済み（この期間の注文に紐づく返金）。ステータス問わずカウント。
    const rfThis = refunds[o.id] || 0;
    if (rfThis > 0) { returnsCount += 1; returnsAmount += rfThis; }
    if (status === "CANCELLED") {
      // 返金完了の注文は「返品・返金済み」側に計上するため、発送前キャンセルからは除外（2区分を排他に）
      if ((refunds[o.id] || 0) > 0) { continue; }
      cancelledCount += 1; cancelledAmt += orderAmount(o);
      const ck = buyerKey(o);
      if (ck) {
        const cb = cancelByBuyer[ck] || (cancelByBuyer[ck] = { count: 0, amount: 0, name: "", orders: [] });
        cb.count += 1; cb.amount += orderAmount(o);
        if (!cb.name && o.buyer_name) cb.name = o.buyer_name;
        cb.orders.push(o.id);
        // 新規=その月に初回有効購入があった人 / 既存=以前から購入歴 / 有効購入なし=キャンセルのみ
        if (firstByBuyer[ck] === undefined) cancelNoBuyer += 1;
        else if (firstByBuyer[ck] >= ge && firstByBuyer[ck] < lt) cancelNew += 1;
        else cancelExist += 1;
      } else cancelNoBuyer += 1;
      for (const li of (o.line_items || [])) {
        cancelledUnits += 1;
        const name = prodName(li);
        const pc = prodCancel[name] || (prodCancel[name] = { ordered: 0, cancelled: 0 });
        pc.cancelled += 1;
      }
      continue;
    }
    if (status === "UNPAID") continue;
    const pay = o.payment || {}; if (pay.currency) currency = pay.currency;
    const gross = sellerAmount(o); const t = jst(o.create_time); // 自社売上＝顧客支払＋TT負担クーポン
    ttFundedTotal += Math.max(0, gross - productPaid(o));
    // 返金済みは売上から差し引く（発送前キャンセルは元々未計上なので対象外）
    const rf = refundDeduction(o, refunds[o.id] || 0);
    if (rf > 0) { refundedAmt += rf; refundedCount += 1; }
    const amt = gross - rf; // ネット売上
    grossSales += gross;
    sales += amt; count += 1;
    const k = buyerKey(o); const rank = rankByOrder[o.id] || 1;
    const isNewCust = !!(k && firstByBuyer[k] !== undefined && firstByBuyer[k] >= ge && firstByBuyer[k] < lt);
    const isRepeatOrder = rank >= 2;
    if (k) { periodBuyers[k] = true; const b = buyers[k] || (buyers[k] = { orders: 0, spent: 0 }); b.orders += 1; b.spent += amt; }
    byDay[t.date] = byDay[t.date] || { sales: 0, units: 0, orders: 0 };
    byDay[t.date].sales += amt; byDay[t.date].orders += 1;
    byHour[t.hour] = byHour[t.hour] || { sales: 0, orders: 0 };
    byHour[t.hour].sales += amt; byHour[t.hour].orders += 1;
    byDow[t.dow] = byDow[t.dow] || { sales: 0, orders: 0 };
    byDow[t.dow].sales += amt; byDow[t.dow].orders += 1;
    if (isNewCust) { newSales += amt; newOrders += 1; newOrderAmts.push(amt); }
    if (isRepeatOrder) { repSales += amt; repOrders += 1; }
    // 商品別の売上にも「TikTok負担クーポン」を按分して足し、「返金済み」も按分して差し引く。
    // li.sale_price は顧客の支払額ベース（TikTok負担クーポンが引かれた後・返金前）なので、
    // そのまま合計すると①自社の実売上より小さくなり粗利が過小評価される（クーポン分）、
    // ②返金済みの分も売上に残ってしまい粗利が過大評価される（返金分）。
    // 注文単位のTT負担額・返金額を、明細の（返金前の）金額比で配分して amt(=gross-rf) に一致させる。
    // 明細への配分：注文のネット売上 amt を明細の支払額の比で配る。返品された明細（明細IDが分かるもの）は0円にし、残りの明細で配る。
    const _liSum = (o.line_items || []).reduce((a, x) => a + (Number(x.sale_price || 0) || 0), 0);
    const _fac = _liSum > 0 ? gross / _liSum : 1;                        // 上代データが無い注文の原価推定用（返品前）
    const _ret = new Set(returnedLineIds(o).map(String));
    const _keep = (o.line_items || []).filter((x) => !_ret.has(String(x.id || "")));
    const _useKeep = _ret.size > 0 && _keep.length > 0 && _keep.length < (o.line_items || []).length;
    const _wSum = (_useKeep ? _keep : (o.line_items || [])).reduce((a, x) => a + (Number(x.sale_price || 0) || 0), 0);
    // 原価推定の基準は実売価格ではなく「上代（値引き前の元の価格）」に揃える。
    // 自社クーポン等の値引きで実売価格が下がっても原価は下がらないはずなので、
    // 実売価格に連動する_facではなく、上代合計(_listTotal)を明細に按分した係数を使う。
    // 上代データが無い注文（このフィールド追加より前に取り込んだ過去分など）は、
    // 従来通り_fac（実売価格ベース）にフォールバックする。
    const _listTotal = listAmount(o);
    const _listFac = (_listTotal > 0 && _liSum > 0) ? (_listTotal / _liSum) : _fac;
    for (const li of (o.line_items || [])) {
      units += 1; byDay[t.date].units += 1;
      const name = prodName(li); const _rawSp = Number(li.sale_price || 0) || 0;
      const _inW = !_useKeep || !_ret.has(String(li.id || ""));
      const sp = _inW && _wSum > 0 ? amt * _rawSp / _wSum : 0;           // この明細のネット売上（明細の合計＝注文のネット売上）
      if (li.room_id === undefined) channel.unknown += sp;
      else if (li.room_id) { channel.live += sp; channel.liveOrders.add(o.id); channel.rooms.add(li.room_id); }
      else channel.other += sp;
      const listSp = _rawSp * _listFac; // この明細の上代按分額（原価推定専用。返金があっても原価は減らさない）
      const p = byProduct[name] || (byProduct[name] = { net: 0, listNet: 0, units: 0, _orders: new Set(), _new: new Set(), _exist: new Set(), sellerSku: "", productId: "", skuUnits: {} });
      if (!p.sellerSku && (li.seller_sku || li.sku_id)) p.sellerSku = String(li.seller_sku || li.sku_id);
      if (!p.productId && li.product_id) p.productId = String(li.product_id);
      if (li.sku_id) p.skuUnits[li.sku_id] = (p.skuUnits[li.sku_id] || 0) + 1;
      p.net += sp; p.listNet += listSp; p.units += 1; p._orders.add(o.id);
      if (k) { if (isNewCust) p._new.add(k); else p._exist.add(k); }
      const pc = prodCancel[name] || (prodCancel[name] = { ordered: 0, cancelled: 0 }); pc.ordered += 1;
      if (isNewCust) { newUnits += 1; const np = newProd[name] || (newProd[name] = { net: 0, listNet: 0, units: 0, _orders: new Set() }); np.net += sp; np.listNet += listSp; np.units += 1; np._orders.add(o.id); }
      if (isRepeatOrder) { repUnits += 1; const rp = repProd[name] || (repProd[name] = { net: 0, listNet: 0, units: 0, _orders: new Set() }); rp.net += sp; rp.listNet += listSp; rp.units += 1; rp._orders.add(o.id); }
    }
  }
  const toArr = (m) => Object.entries(m).map(([name, v]) => ({
    name, net: Math.round(v.net), listNet: Math.round(v.listNet || 0), units: v.units, orders: v._orders.size,
    newBuyers: v._new ? v._new.size : 0, existBuyers: v._exist ? v._exist.size : 0,
    sellerSku: v.sellerSku || "", productId: v.productId || "", skuUnits: v.skuUnits || {},
  })).sort((a, b) => b.net - a.net);
  const products = toArr(byProduct);
  const newCustomerProducts = toArr(newProd);
  const repeatCustomerProducts = toArr(repProd);
  const productCancel = Object.entries(prodCancel)
    .map(([name, v]) => { const tot = v.ordered + v.cancelled; return { name, ordered: v.ordered, cancelled: v.cancelled, total: tot, rate: tot ? v.cancelled / tot : 0 }; })
    .filter((r) => r.cancelled > 0)
    .sort((a, b) => (b.rate - a.rate) || (b.cancelled - a.cancelled));
  const days = Object.entries(byDay).map(([date, v]) => ({ date, ...v })).sort((a, b) => (a.date < b.date ? -1 : 1));
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, ...(byHour[h] || { sales: 0, orders: 0 }) }));
  const dows = Array.from({ length: 7 }, (_, d) => ({ dow: d, ...(byDow[d] || { sales: 0, orders: 0 }) }));
  let newCount = 0, existingCount = 0;
  const newSpends = [], existSpends = []; // 顧客ごとの購入金額（新規/既存）
  for (const k of Object.keys(periodBuyers)) {
    const spend = buyers[k] ? buyers[k].spent : 0;
    if (firstByBuyer[k] !== undefined && firstByBuyer[k] >= ge && firstByBuyer[k] < lt) { newCount += 1; newSpends.push(spend); }
    else { existingCount += 1; existSpends.push(spend); }
  }
  const meanOf = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  const medianOf = (arr) => { if (!arr.length) return 0; const s = arr.slice().sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const totalCustomers = newCount + existingCount;
  const repeatBuyers = Object.values(buyers).filter((b) => b.orders >= 2).length;
  const totalOrders = count + cancelledCount;
  // ===== キャンセルの顧客分析 =====
  const cancelBuyerArr = Object.entries(cancelByBuyer).map(([k, v]) => ({ key: k, count: v.count, amount: v.amount, name: v.name || "", orders: v.orders || [] }));
  const repeatCancelers = cancelBuyerArr.filter((c) => c.count >= 2).sort((a, b) => b.count - a.count);
  const repeatCancelOrders = repeatCancelers.reduce((s, c) => s + c.count, 0);
  const cancelUniqueBuyers = cancelBuyerArr.length;
  // 「誰」=購入者名 + TikTok user_id + 該当注文ID（店舗オーナーがセラーセンターで特定できるように）
  const repeatCancelersView = repeatCancelers.slice(0, 50).map((c, i) => ({
    rank: i + 1, name: c.name || "(名前なし)", userId: String(c.key), count: c.count, amount: c.amount, orderIds: c.orders.slice(0, 20),
  }));
  const cancellationDetail = {
    repeatCancelerCount: repeatCancelers.length, // 2回以上キャンセルした顧客数
    repeatCancelOrders, // その顧客らの累計キャンセル件数
    cancelUniqueBuyers, // キャンセルした延べ顧客（ユニーク）
    repeatCancelerRatio: cancelUniqueBuyers ? repeatCancelers.length / cancelUniqueBuyers : 0,
    newCancels: cancelNew, existCancels: cancelExist, noPurchaseCancels: cancelNoBuyer,
    newCancelRatio: cancelledCount ? cancelNew / cancelledCount : 0,
    existCancelRatio: cancelledCount ? cancelExist / cancelledCount : 0,
    list: repeatCancelersView,
  };
  // ===== 発送後返品の顧客分析（今月何回・累計何回、氏名・TikTok ID） =====
  // refunds(returns API由来, 直近400日)を注文に紐づけ、購入者ごとに集計。
  const retByBuyer = {};
  for (const o of allOrders) {
    const rf = refunds[o.id] || 0; if (rf <= 0) continue;
    const k = buyerKey(o); if (!k) continue;
    const t0 = Number(o.create_time) || 0; const inPeriod = t0 >= ge && t0 < lt;
    const b = retByBuyer[k] || (retByBuyer[k] = { key: k, name: "", monthCount: 0, monthAmt: 0, totalCount: 0, totalAmt: 0, monthOrders: [] });
    if (!b.name && o.buyer_name) b.name = o.buyer_name;
    b.totalCount += 1; b.totalAmt += rf;
    if (inPeriod) { b.monthCount += 1; b.monthAmt += rf; b.monthOrders.push(o.id); }
  }
  const retArr = Object.values(retByBuyer);
  const retThisMonth = retArr.filter((b) => b.monthCount > 0);
  const retRepeatMonth = retThisMonth.filter((b) => b.monthCount >= 2);
  const returnCustomers = {
    monthReturnOrders: retThisMonth.reduce((s, b) => s + b.monthCount, 0),
    monthReturnBuyers: retThisMonth.length,
    monthRepeatBuyers: retRepeatMonth.length,
    list: retThisMonth
      .sort((a, b) => (b.monthCount - a.monthCount) || (b.totalCount - a.totalCount) || (b.monthAmt - a.monthAmt))
      .slice(0, 100)
      .map((b, i) => ({ rank: i + 1, name: b.name || "", userId: String(b.key), monthCount: b.monthCount, totalCount: b.totalCount, monthAmt: b.monthAmt, totalAmt: b.totalAmt, orderIds: b.monthOrders.slice(0, 20) })),
  };
  // 注文ベース: 新規購入(初回注文) + 既存購入(2回目以降) = 注文数(count) になるよう算出
  const firstOrders = count - repOrders;
  const customers = {
    available: count > 0,
    // 注文ベース（新規購入 + 既存購入 = 注文数）
    firstOrders, repeatOrders: repOrders,
    newOrderRatio: count ? firstOrders / count : 0,
    repeatOrderRate: count ? repOrders / count : 0,
    // 実人数（ユニーク・参考）
    unique: totalCustomers, repeat: repeatBuyers,
    repeatRate: totalCustomers ? repeatBuyers / totalCustomers : 0,
    newCount, existingCount, newRatio: totalCustomers ? newCount / totalCustomers : 0,
    newSales, newOrders, newUnits, newAov: newOrders ? newSales / newOrders : 0,
    // 新規の「1注文あたり」中央値（平均=newAov）
    newOrderMedian: medianOf(newOrderAmts),
    repSales, repOrders, repUnits, repAov: repOrders ? repSales / repOrders : 0,
    // 顧客ごと（1人あたり・期間の全注文合計）平均・中央値
    newCustAvg: meanOf(newSpends), newCustMedian: medianOf(newSpends), newCustN: newSpends.length,
    existCustAvg: meanOf(existSpends), existCustMedian: medianOf(existSpends), existCustN: existSpends.length,
  };
  // ===== 推移（週次・月次）: 取得済み全期間を対象に新規購入者・売上を集計（期間フィルタに依存しない） =====
  const wkB = {}, moB = {}, dayB = {};
  const weekStart = (dateStr) => {
    const d = new Date(dateStr + "T00:00:00Z");
    const dow = d.getUTCDay();
    const diff = (dow === 0 ? 6 : dow - 1);
    d.setUTCDate(d.getUTCDate() - diff);
    return d.toISOString().slice(0, 10);
  };
  for (const o of valid) {
    const tt = jst(o.create_time);
    const sa = sellerAmount(o); // 自社売上＝顧客支払＋TT負担クーポン
    const amt = Math.max(0, sa - refundDeduction(o, refunds[o.id] || 0));
    const liN = (o.line_items || []).length;
    const isFirst = (rankByOrder[o.id] || 1) === 1;
    const mk = tt.date.slice(0, 7);
    const wkey = weekStart(tt.date);
    const M = moB[mk] || (moB[mk] = { key: mk, sales: 0, orders: 0, units: 0, newBuyers: 0 });
    M.sales += amt; M.orders += 1; M.units += liN; if (isFirst) M.newBuyers += 1;
    const W = wkB[wkey] || (wkB[wkey] = { key: wkey, sales: 0, orders: 0, units: 0, newBuyers: 0 });
    W.sales += amt; W.orders += 1; W.units += liN; if (isFirst) W.newBuyers += 1;
    const D = dayB[tt.date] || (dayB[tt.date] = { key: tt.date, sales: 0, orders: 0, units: 0, newBuyers: 0 });
    D.sales += amt; D.orders += 1; D.units += liN; if (isFirst) D.newBuyers += 1;
  }
  const withRep = (b) => ({ ...b, repeatOrders: b.orders - b.newBuyers });
  const weekly = Object.values(wkB).sort((a, b) => (a.key < b.key ? -1 : 1)).map(withRep);
  const monthly = Object.values(moB).sort((a, b) => (a.key < b.key ? -1 : 1)).map(withRep);
  const daysAll = Object.values(dayB).sort((a, b) => (a.key < b.key ? -1 : 1)).map(withRep);
  // ===== ばーびー(@.choice2)の配信時間をマージ（日次があれば優先、無ければ月次を背景） =====
  const LH = LIVE_HOURS || {};
  const lhDaily = { ...(LH.daily || {}), ...(RUNTIME_LIVE_DAILY || {}) }; // 静的＋Blob日次を合成（Blob優先）
  const lhMonthly = { ...(LH.monthly || {}), ...(RUNTIME_LIVE_MONTHLY || {}) }; // 静的＋ランキング自動取得（自動優先）
  const hasDaily = Object.keys(lhDaily).length > 0;
  // ===== 視聴指標（Backstage「LIVE分析」を live_ingest で手動入力・任意項目） =====
  // 合計が意味を持つ指標（インプレッション/視聴者/コメント投稿者/新規フォロワー）は合算、
  // 瞬間値・平均値の指標（PCU/ACU/平均視聴時間）はデータがある日の単純平均にする。
  const VIEW_SUM_FIELDS = ["impressions", "viewers", "commenters", "newFollowers"];
  const VIEW_AVG_FIELDS = ["pcu", "acu", "avgWatchSec"];
  function viewMetricsFor(dateKeys) {
    const sum = {}, avgSum = {}, avgCnt = {};
    let any = false;
    for (const dk of dateKeys) {
      const v = lhDaily[dk]; if (!v) continue;
      for (const f of VIEW_SUM_FIELDS) if (v[f] != null) { any = true; sum[f] = (sum[f] || 0) + Number(v[f]); }
      for (const f of VIEW_AVG_FIELDS) if (v[f] != null) { any = true; avgSum[f] = (avgSum[f] || 0) + Number(v[f]); avgCnt[f] = (avgCnt[f] || 0) + 1; }
    }
    if (!any) return null;
    const out = { ...sum };
    for (const f of VIEW_AVG_FIELDS) if (avgCnt[f]) out[f] = Math.round(avgSum[f] / avgCnt[f]);
    return out;
  }
  for (const d of daysAll) {
    const v = lhDaily[d.key];
    d.liveSec = v ? (v.sec || 0) : 0;
    d.liveCount = v ? (v.liveCount || 0) : 0;
    d.liveHasData = !!v;
    d.view = viewMetricsFor([d.key]);
  }
  // 配信はあったが注文が無い日も daysAll に含める（日別/週別の配信時間合計が月別と一致するように）
  const dayKeySet = new Set(daysAll.map((d) => d.key));
  for (const dk of Object.keys(lhDaily)) {
    if (!dayKeySet.has(dk) && (lhDaily[dk].sec || 0) > 0) {
      const v = lhDaily[dk];
      daysAll.push({ key: dk, sales: 0, orders: 0, units: 0, newBuyers: 0, repeatOrders: 0, liveSec: v.sec || 0, liveCount: v.liveCount || 0, liveHasData: true, view: viewMetricsFor([dk]) });
    }
  }
  daysAll.sort((a, b) => (a.key < b.key ? -1 : 1));
  for (const w of weekly) {
    let sec = 0, cnt = 0, days = 0, has = false; const ws = new Date(w.key + "T00:00:00Z");
    const wkKeys = [];
    for (let i = 0; i < 7; i++) {
      const dk = new Date(ws.getTime() + i * 86400000).toISOString().slice(0, 10);
      wkKeys.push(dk);
      const v = lhDaily[dk]; if (v) { has = true; sec += v.sec || 0; cnt += v.liveCount || 0; if ((v.sec || 0) > 0) days++; }
    }
    w.liveSec = sec; w.liveCount = cnt; w.liveDays = days; w.liveHasData = has;
    w.view = viewMetricsFor(wkKeys);
  }
  for (const m of monthly) {
    let sec = 0, cnt = 0, days = 0, has = false;
    const moKeys = [];
    for (const dk of Object.keys(lhDaily)) {
      if (dk.slice(0, 7) === m.key) { moKeys.push(dk); const v = lhDaily[dk]; has = true; sec += v.sec || 0; cnt += v.liveCount || 0; if ((v.sec || 0) > 0) days++; }
    }
    if (!has && lhMonthly[m.key]) { const mv = lhMonthly[m.key]; sec = mv.sec || 0; cnt = mv.liveCount || 0; m.liveDaysUnknown = true; }
    m.liveSec = sec; m.liveCount = cnt; m.liveDays = days; m.liveHasData = has || !!lhMonthly[m.key];
    m.view = viewMetricsFor(moKeys);
  }
  const liveHoursMeta = {
    creator: LH.creator || "", displayName: LH.displayName || "", updated: LH.updated || null,
    hasDaily, months: Object.keys(lhMonthly),
    latestDaily: hasDaily ? Object.keys(lhDaily).sort().slice(-1)[0] : null,
  };
  const trends = { weekly, monthly, daysAll, liveHoursMeta };
  return {
    currency,
    totals: { sales, grossSales, refundedAmt, refundedCount, ttFunded: ttFundedTotal, orders: count, units, aov: count ? sales / count : 0 },
    channel: { live: Math.round(channel.live), other: Math.round(channel.other), unknown: Math.round(channel.unknown), liveOrders: channel.liveOrders.size, rooms: channel.rooms.size },
    offLive: offLiveAnalysis(valid, ge, lt, refunds, rankByOrder),
    returns: { count: returnsCount, amount: returnsAmount },
    returnCustomers,
    cancellations: { count: cancelledCount, amount: cancelledAmt, units: cancelledUnits, rate: totalOrders ? cancelledCount / totalOrders : 0, totalOrders, ...cancellationDetail },
    products, newCustomerProducts, repeatCustomerProducts, productCancel,
    days, hours, dows, customers, trends,
  };
}

// SD仕入台帳の集計（請求書照合用）。指定月(sinceStr..untilStr, YYYY-MM-DD)の明細を月別・購入先別に集計。
function summarizePurchases(sinceStr, untilStr) {
  const rows = PURCHASES || [];
  if (!rows.length) return { available: false, meta: PURCHASES_META || { rows: 0 } };
  const inRange = (d) => d && (!sinceStr || d >= sinceStr) && (!untilStr || d <= untilStr);
  const period = rows.filter((r) => inRange(r.date));
  const sum = (arr) => arr.reduce((a, r) => { a.amount += r.cost * r.qty; a.qty += r.qty; return a; }, { amount: 0, qty: 0 });
  const groupBy = (arr, keyFn) => {
    const m = {};
    for (const r of arr) { const k = keyFn(r); const g = m[k] || (m[k] = { key: k, amount: 0, qty: 0, lines: 0 }); g.amount += r.cost * r.qty; g.qty += r.qty; g.lines += 1; }
    return Object.values(m);
  };
  const byVendor = groupBy(period, (r) => r.vendor || "(不明)").sort((a, b) => b.amount - a.amount);
  const byMonthAll = groupBy(rows, (r) => (r.date || "").slice(0, 7)).sort((a, b) => (a.key < b.key ? 1 : -1));
  const detail = period.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .map((r) => ({ date: r.date, vendor: r.vendor, name: r.name, color: r.color, base: r.base, cost: r.cost, qty: r.qty, amount: r.cost * r.qty }));
  const tot = sum(period);
  return {
    available: true,
    meta: PURCHASES_META || { rows: rows.length },
    period: { sinceStr, untilStr, amount: tot.amount, qty: tot.qty, lines: period.length, vendors: byVendor.length },
    byVendor, byMonthAll, detail: detail.slice(0, 500),
  };
}
// 商品名から「ブランド名」を推定（非SD＝個別ブランド用。あくまで推定）。
// 1) 【】（）［］ などの注記を除去 2) よく出るブランド表記を優先抽出 3) ラテン語ブランド語 4) 先頭の意味語 5) 不明
const BRAND_HINTS = [
  "skypink", "sky pink", "la brille", "blueeast", "speranza", "merry jenny", "snidel", "gelato pique",
  "axes femme", "earth music", "titivate", "fifth", "dholic", "gogosing", "stylenanda",
];
function brandFromTitle(title) {
  let t = String(title || "");
  if (!t) return "ブランド不明";
  const low = t.toLowerCase();
  for (const b of BRAND_HINTS) { if (low.includes(b)) return b.replace(/\b\w/g, (c) => c.toUpperCase()); }
  // 注記を除去
  let s = t.replace(/[【［(（《].*?[】］)）》]/g, " ").replace(/\s+/g, " ").trim();
  // ラテン文字のブランドらしき連なり（2文字以上）
  const lat = s.match(/[A-Za-z][A-Za-z&'’\- ]{1,}[A-Za-z]/);
  if (lat) { const w = lat[0].trim(); if (w.length >= 2 && !/^(the|and|set|for|new)$/i.test(w)) return w; }
  // 末尾の「〜東京」「〜ブランド」等のブランド慣用
  const jp = s.match(/([゠-ヿ一-鿿A-Za-z]{2,8})(?:東京|公式|ブランド)/);
  if (jp) return jp[1];
  return "ブランド不明";
}
// 集計結果に原価・粗利をマージ（破壊的にaggを更新）。原価の出どころで「シート」と「推定」に分けて集計。
function applyCosts(agg, sheet) {
  let revenue = 0, cogs = 0; const srcCount = {};
  const S = { revenue: 0, cogs: 0, products: 0, units: 0 }, E = { revenue: 0, cogs: 0, products: 0, units: 0 };
  const byBrand = {}; const unitByName = {};
  for (const p of agg.products) {
    const c = costFor(p, sheet);
    p.costUnit = c.unit; p.costTotal = c.total;
    p.grossProfit = p.net - p.costTotal;
    p.margin = p.net ? p.grossProfit / p.net : 0;
    p.costSource = c.source;
    p.brand = brandFromTitle(p.name);
    unitByName[p.name] = c;
    delete p.skuUnits;
    revenue += p.net; cogs += p.costTotal;
    const T = c.source === "estimate" ? E : S;
    T.revenue += p.net; T.cogs += p.costTotal; T.products += 1; T.units += p.units;
    if (c.source === "estimate") {
      const g = byBrand[p.brand] || (byBrand[p.brand] = { brand: p.brand, revenue: 0, cogs: 0, units: 0, products: 0 });
      g.revenue += p.net; g.cogs += p.costTotal; g.units += p.units; g.products += 1;
    }
    srcCount[c.source] = (srcCount[c.source] || 0) + 1;
  }
  for (const list of [agg.newCustomerProducts || [], agg.repeatCustomerProducts || []]) {
    for (const p of list) {
      const c = unitByName[p.name] || costFor(p, sheet);
      p.costUnit = c.unit; p.costTotal = c.unit * p.units;
      p.grossProfit = p.net - p.costTotal; p.margin = p.net ? p.grossProfit / p.net : 0;
      p.costSource = c.source;
    }
  }
  const fin = (x) => ({ ...x, grossProfit: x.revenue - x.cogs });
  agg.profit = {
    revenue, cogs, grossProfit: revenue - cogs, grossMargin: revenue ? (revenue - cogs) / revenue : 0, assumeRate: ASSUME_RATE, sources: srcCount,
    split: { sheet: fin(S), estimate: { ...fin(E), byBrand: Object.values(byBrand).sort((a, b) => b.cogs - a.cogs) } },
  };
  agg.costMeta = {
    rate: ASSUME_RATE,
    totalProducts: agg.products.length,
    matchedProducts: agg.products.filter((p) => p.costSource !== "estimate").length,
    sources: srcCount,
    sheet: { updatedAt: sheet.updatedAt, skus: sheet.count },
  };
}

// セラーセンターで「表示中（販売可能）」の商品か。停止/下書き/削除/凍結/審査中などは非表示として除外。
function isShownStatus(s) {
  const x = String(s || "").toUpperCase();
  if (!x) return true; // 不明は安全側で含める
  return !/(DEACTIV|DRAFT|DELET|FREEZE|FROZEN|SUSPEND|PENDING|FAIL|REVIEW|BANNED|REMOV|OFFLINE|UNLIST)/.test(x);
}
// TikTok実在庫（商品）に、シートの原価・帳簿在庫を合わせて agg.ttStock を作る。
function applyTTInventory(agg, ttProducts, sheet) {
  const all = ttProducts || [];
  const shown = all.filter((p) => isShownStatus(p.status)); // 非表示商品は在庫に反映しない
  const items = shown.map((p) => {
    const skus = p.skus || [];
    const prices = skus.map((s) => s.price).filter((x) => x > 0);
    const salePrice = prices.length ? Math.round(prices.reduce((a, b) => a + b, 0) / prices.length) : null;
    const g = sheetGroup(sheet, p.id, p.title);
    let stockValue = 0, valued = 0, bookStock = null, costs = [];
    for (const s of skus) {
      const r = s.skuId ? sheet.bySku.get(s.skuId) : null;
      const c = (r && r.cost > 0) ? r.cost : (g && g.cost) || null;
      if (c != null) { costs.push(c); stockValue += c * (s.stock || 0); valued += 1; }
      if (r) bookStock = (bookStock || 0) + (Number(r.bookStock) || 0);
    }
    if (bookStock == null && g) bookStock = g.bookStock;
    let cost = costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) / costs.length) : null;
    let costSource = cost != null ? "sheet" : "estimate";
    const stock = (typeof p.stock === "number") ? p.stock : null;
    if (cost == null && salePrice) { cost = Math.round(salePrice * ASSUME_RATE); }
    if (!valued) stockValue = (cost != null && stock != null) ? cost * stock : null;
    const margin = (salePrice && cost != null) ? (salePrice - cost) / salePrice : null;
    const diff = (stock != null && bookStock != null) ? stock - bookStock : null;
    return { id: p.id, title: p.title, status: p.status, link: p.link, image: p.image, stock, bookStock, diff, skus, salePrice, cost, costSource, stockValue, margin };
  }).sort((a, b) => (b.stock || 0) - (a.stock || 0));
  const sum = (f) => items.reduce((s, x) => s + (x[f] || 0), 0);
  agg.ttStock = {
    available: true, count: items.length, totalStock: sum("stock"), totalStockValue: sum("stockValue"),
    totalBookStock: sum("bookStock"), diffItems: items.filter((x) => x.diff).length,
    matched: items.filter((x) => x.costSource !== "estimate").length,
    activeCount: items.length, hiddenExcluded: all.length - shown.length, totalAll: all.length,
    sheet: { updatedAt: sheet.updatedAt, skus: sheet.count },
    items,
  };
}

function toUnix(dateStr, endOfDay) {
  const d = new Date(dateStr + "T00:00:00Z");
  let sec = Math.floor(d.getTime() / 1000) - 9 * 3600;
  if (endOfDay) sec += 24 * 3600;
  return sec;
}
function resolveRange(since, until) {
  const now = new Date();
  const todayJst = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  let s = since, u = until === "today" || !until ? todayJst : until;
  const m = /^-(\d+)d$/.exec(since || "");
  if (m) {
    // 「直近N日」＝今日を含むN日間。today−(N−1) を起点にする（従来は today−N でN+1日ぶんになっていた）。
    const back = new Date(now.getTime() + 9 * 3600 * 1000);
    back.setUTCDate(back.getUTCDate() - Math.max(0, Number(m[1]) - 1));
    s = back.toISOString().slice(0, 10);
  }
  return { ge: toUnix(s, false), lt: toUnix(u, true), sinceStr: s, untilStr: u };
}

export default async function handler(req, res) {
  const env = {
    store: process.env.TTS_SHOP || "",
    key: process.env.TTS_APP_KEY,
    secret: process.env.TTS_APP_SECRET,
    token: process.env.TTS_ACCESS_TOKEN,
    refresh: process.env.TTS_REFRESH_TOKEN,
  };
  // 軽量デバッグ(GET): 当月の配信時間マージ結果だけを返す（配信時間が出ない原因の切り分け用）。
  if (req.method === "GET" && req.query && req.query.debug === "live") {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    try {
      const daily = await loadLiveDaily();
      const dkeys = Object.keys(daily || {}).sort();
      const monSum = {};
      for (const k of dkeys) { const mk = k.slice(0, 7); monSum[mk] = (monSum[mk] || 0) + (daily[k].sec || 0); }
      let rk = { monthly: {}, daily: {} }; try { rk = await fetchBarbieFromRanking(); } catch (e) {}
      res.status(200).json({
        ok: true,
        blobDailyDays: dkeys.length,
        blobDailyRange: dkeys.length ? (dkeys[0] + "〜" + dkeys[dkeys.length - 1]) : null,
        blobMonthlySec: monSum,
        rankingMonthlyKeys: Object.keys(rk.monthly || {}),
        rankingDailyDays: Object.keys(rk.daily || {}).length,
      });
    } catch (e) { res.status(200).json({ ok: false, error: String((e && e.message) || e) }); }
    return;
  }
  if (req.method !== "POST") { res.status(405).json({ error: "POST only" }); return; }
  if (!env.key || !env.secret) {
    res.status(500).json({ error: "TTS_APP_KEY / TTS_APP_SECRET が未設定です（トークンは KV の tts-token-state.json から読みます）" });
    return;
  }
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const mode = (body && body.mode) || "dashboard";
  try {
    const shop = await getShop(env);
    if (mode === "shop") {
      res.status(200).json({ name: shop.name || env.store, region: shop.region || "JP", currency: "JPY" });
      return;
    }
    // 軽量モード（ドリル/売れ筋の期間内訳など）: 返金API・商品在庫取得・仕入台帳・原価計算を省いて高速返却。
    const light = !!(body && (body.light || body.mode === "drill"));
    const R = resolveRange(body && body.since, body && body.until);
    // 精算の取り込みは注文を読まずに先に行う（外部呼び出しの回数を節約）
    if (mode === "finance_sync") { res.status(200).json(await syncFinance(env, shop.cipher, Math.min(40, Number(body && body.budget) || FIN_BUDGET))); return; }
    if (mode === "health") { res.status(200).json((await loadHealth()) || { ok: false, error: "まだ点検していません" }); return; }
    const allOrders = await getAllOrders(env, shop.cipher);
    if (mode === "health_check") { res.status(200).json(await runHealthCheck(env, shop, allOrders)); return; }
    // 今月の売上着地予想（MICALLE商品と通常商品を分けて計算）と、その設定（トクトク日程・MICALLE月）の保存
    if (mode === "forecast" || mode === "forecast_config" || mode === "forecast_snapshot" || mode === "forecast_review") {
      const FC_PATH = "tts-forecast-config.json";
      const { get, put } = await import("../lib/blob.js");
      let cfg = {};
      try { const r = await get(FC_PATH); if (r && r.stream) cfg = JSON.parse(await new Response(r.stream).text()); } catch (e) {}
      if (mode === "forecast_config") {
        const m = String((body && body.month) || "");
        if (!/^\d{4}-\d{2}$/.test(m)) { res.status(200).json({ ok: false, error: "month は YYYY-MM で指定してください" }); return; }
        cfg.sales = cfg.sales || {}; cfg.micallePeriods = cfg.micallePeriods || {};
        const sl = body.sale;
        if (sl === null) cfg.sales[m] = null;
        else if (sl && /^\d{4}-\d{2}-\d{2}$/.test(sl.start) && /^\d{4}-\d{2}-\d{2}$/.test(sl.end) && sl.start <= sl.end) cfg.sales[m] = { start: sl.start, end: sl.end, kind: sl.kind === "thanks" ? "thanks" : "sale" };
        else if (sl !== undefined) { res.status(200).json({ ok: false, error: "トクトク期間の開始日・終了日を正しく入れてください" }); return; }
        const mp = body.micalle;
        if (mp === null) cfg.micallePeriods[m] = null;
        else if (mp && /^\d{4}-\d{2}-\d{2}$/.test(mp.start) && /^\d{4}-\d{2}-\d{2}$/.test(mp.end) && mp.start <= mp.end) cfg.micallePeriods[m] = { start: mp.start, end: mp.end };
        else if (mp !== undefined) { res.status(200).json({ ok: false, error: "MICALLE期間の開始日・終了日を正しく入れてください" }); return; }
        await put(FC_PATH, JSON.stringify(cfg));
        res.status(200).json({ ok: true, cfg });
        return;
      }
      const rf = await getRefundsByOrder(env, shop.cipher);
      const core = {}, mic = {};
      let first = null;
      for (const o of allOrders) {
        if (EXCLUDE.has(o.status || o.order_status || "")) continue;
        const t = Number(o.create_time) || 0; if (!t) continue;
        const d = new Date((t + 9 * 3600) * 1000).toISOString().slice(0, 10);
        if (!first || d < first) first = d;
        const sa = sellerAmount(o);
        const amt = Math.max(0, sa - refundDeduction(o, rf.byOrder[o.id] || 0));
        const li = o.line_items || [];
        const tot = li.reduce((s, x) => s + (Number(x.sale_price) || 0), 0);
        const share = tot ? li.filter((x) => isMicalleProduct(x.product_name)).reduce((s, x) => s + (Number(x.sale_price) || 0), 0) / tot : 0;
        mic[d] = (mic[d] || 0) + amt * share;
        core[d] = (core[d] || 0) + amt * (1 - share);
      }

      const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const month = today.slice(0, 7); // 予想は当月のみ
      const fc = computeForecast({ core, mic, cfg: { sales: cfg.sales || {}, micallePeriods: cfg.micallePeriods || {}, dataStart: first || today }, today, month });
      // 毎日の予想を保存（その日の最初の1回。月末の予実振り返りに使う）
      const LOG_PATH = "tts-forecast-log.json";
      let log = { snaps: [] };
      try { const r = await get(LOG_PATH); if (r && r.stream) log = JSON.parse(await new Response(r.stream).text()); } catch (e) {}
      log.snaps = log.snaps || [];
      if (!rf.error && fc.ok && !log.snaps.some((x) => x.date === today)) {
        log.snaps.push(snapshotOf(fc));
        log.snaps = log.snaps.slice(-500);
        try { await put(LOG_PATH, JSON.stringify(log)); } catch (e) {}
      }
      const mergedSales = mergeSales(cfg);
      if (mode === "forecast_snapshot") { res.status(200).json({ ok: true, saved: today, snapshots: log.snaps.length }); return; }
      const [ty, tm] = month.split("-").map(Number);
      const prev = new Date(Date.UTC(ty, tm - 2, 1)).toISOString().slice(0, 7);
      const reviewMonth = mode === "forecast_review" && /^\d{4}-\d{2}$/.test(String(body && body.month)) ? body.month : prev;
      const review = log.snaps.some((x) => x.date.slice(0, 7) === reviewMonth) ? computeReview({ core, mic, month: reviewMonth, snapshots: log.snaps, sales: mergedSales }) : null;
      if (mode === "forecast_review") { res.status(200).json(review || { ok: false, error: reviewMonth + " の予想記録がありません" }); return; }
      res.status(200).json({ ...fc, review, refundError: rf.error || null });
      return;
    }
    // 月次の締め（確定データの保存）と、締め済みの月の一覧
    if (mode === "close_months" || mode === "archive_status") {
      if (mode === "archive_status") { const a = await loadArchive(); res.status(200).json({ ok: true, closeAfterDays: CLOSE_AFTER_DAYS, months: a.months }); return; }
      const rf = await getRefundsByOrder(env, shop.cipher);
      if (rf.error) { res.status(200).json({ ok: false, error: "返金データを取得できなかったため締めを見送りました: " + rf.error }); return; }
      res.status(200).json(await closeMonths(allOrders, rf.byOrder));
      return;
    }
    // AIに聞く：画面の数字（context）と質問をClaude APIに渡して答えを返す。APIキーはWorkerのシークレット ANTHROPIC_API_KEY
    if (mode === "ask") {
      // 画面で選んだ期間に加え、今月・先月・先々月の数字（商品別を含む）をサーバー側で足して渡す
      const months = {};
      try {
        const rf = await getRefundsByOrder(env, shop.cipher);
        const cur = new Date(Date.now() + 9 * 3600 * 1000);
        for (let i = 0; i < 3; i++) {
          const d = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() - i, 1));
          const m = d.toISOString().slice(0, 7);
          const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
          const R = resolveRange(m + "-01", i === 0 ? "today" : last);
          const a = aggregate(allOrders, R.ge, R.lt, rf.byOrder);
          const t = a.totals || {};
          const prod = (arr, n) => (arr || []).slice(0, n).map((x) => ({ name: x.name, sales: x.net, units: x.units, orders: x.orders, newBuyers: x.newBuyers, existBuyers: x.existBuyers }));
          months[m] = {
            range: [R.sinceStr, R.untilStr], partial: i === 0,
            totals: { sales: Math.round(t.sales || 0), orders: t.orders, units: t.units, aov: Math.round(t.aov || 0), refunded: Math.round(t.refundedAmt || 0) },
            cancellations: a.cancellations ? { count: a.cancellations.count, rate: a.cancellations.rate } : null,
            customers: a.customers ? Object.fromEntries(Object.entries(a.customers).filter(([, v]) => typeof v !== "object")) : null,
            topProducts: prod(a.products, 30),
          };
        }
      } catch (e) { months.error = String((e && e.message) || e); }
      const b = body || {};
      b.context = { ...(b.context || {}), months };
      res.status(200).json(await askClaude(b));
      return;
    }
    // 精算（TikTokからの振込）の取り込みと、月ごとのすり合わせ
    if (mode === "finance") {
      const rf = await getRefundsByOrder(env, shop.cipher);
      const f = await loadFinance();
      const cur = jstMonthOf(Date.now() / 1000);
      const months = []; for (let i = 0; i < 4; i++) { const d = new Date(Date.UTC(Number(cur.slice(0, 4)), Number(cur.slice(5, 7)) - 1 - i, 1)); const m = d.toISOString().slice(0, 7); if (m >= FIN_START.slice(0, 7)) months.push(m); }
      const pays = paymentsByMonth(f);
      res.status(200).json({ ok: true, lastSync: f.lastSync, lastErrors: f.lastErrors || [], pendingStatements: Object.values(f.statements).filter((x) => !x.done).length, months: months.map((m) => ({ ...reconcileMonth(allOrders, rf.byOrder || {}, f, m), paidInMonth: Math.round(pays[m] || 0) })) });
      return;
    }
    // 事業部の売上管理シート（R8 随時売上）に貼る月次明細。ツールの売上と1円単位で一致する。
    if (mode === "sales_lines") {
      const month = /^\d{4}-\d{2}$/.test(String(body && body.month)) ? body.month : jstMonthOf(Date.now() / 1000);
      const rf = await getRefundsByOrder(env, shop.cipher);
      res.status(200).json(salesLines(allOrders, rf, month));
      return;
    }
    // 顧客の継続購入（リピート）分析：全期間の注文から、初回購入月ごとのリピート率・リピーターの購入頻度と金額を返す
    if (mode === "cohort") {
      let rf = {};
      try { rf = (await getRefundsByOrder(env, shop.cipher)).byOrder || {}; } catch (e) { /* 返金が取れなくても集計は返す */ }
      res.status(200).json(cohortAnalysis(allOrders, rf, { buyerKey, sellerAmount, exclude: EXCLUDE, refundDeduction }));
      return;
    }
    if (!light) {
      let rk = { monthly: {}, daily: {} };
      try { rk = await fetchBarbieFromRanking(); } catch (e) {}
      RUNTIME_LIVE_MONTHLY = rk.monthly || {};
      try { const bd = await loadLiveDaily(); RUNTIME_LIVE_DAILY = { ...bd, ...(rk.daily || {}) }; } catch (e) { RUNTIME_LIVE_DAILY = rk.daily || {}; }
    }
    let refunds = { byOrder: {}, completed: 0, total: 0, error: null };
    let refundsApplied = false;
    if (!light) {
      try { refunds = await getRefundsByOrder(env, shop.cipher); refundsApplied = true; }
      catch (e) { refunds = { byOrder: {}, completed: 0, total: 0, error: String((e && e.message) || e) }; }
    } else {
      // H-3: lightモードは返金APIを新規に叩かないが、温かいキャッシュがあれば適用して
      //      本体ダッシュボードとドリルの売上（返金差引後）を一致させる。
      const cached = peekRefundCache(shop.cipher);
      if (cached) { refunds = cached; refundsApplied = true; }
    }
    if (!light && refundsApplied && !refunds.error) { try { await closeMonths(allOrders, refunds.byOrder); } catch (err) { /* 締め失敗は表示に影響させない */ } }
    const agg = aggregate(allOrders, R.ge, R.lt, refunds.byOrder);
    // agg.returns は選択期間の注文に紐づく返金（aggregate内で算出）。全期間の合計は参考情報として保持。
    agg.refundInfo = { completed: refunds.completed, total: refunds.total, allTimeAmount: refunds.refundTotal || 0, allTimeOrders: refunds.refundOrders || 0, error: refunds.error, refundsApplied };
    // 比較モード: 重い在庫取得(getAllProducts)と仕入台帳を省き、売上・顧客・返金・粗利・配信は保持して高速化。
    const skipInv = !!(body && body.compare);
    if (!light) {
      const sheet = await loadSheetIndex();
      applyCosts(agg, sheet);
      // 送料コスト（エンコントロ請求書・月次手入力）を粗利から差し引く
      try {
        const shipMonthly = await loadShippingMonthly();
        agg.shippingMonthly = shipMonthly;
        const shipping = computeShippingCost(allOrders, R.sinceStr, R.untilStr, shipMonthly);
        if (shipping) {
          agg.profit.shipping = shipping;
          agg.profit.grossProfit -= shipping.total;
          agg.profit.grossMargin = agg.profit.revenue ? agg.profit.grossProfit / agg.profit.revenue : 0;
        }
      } catch (e) { /* 送料データ取得失敗はダッシュボード本体に影響させない */ }
      if (!skipInv) {
        // TikTok Shop 実在庫（商品権限が必要。失敗してもダッシュボード本体は表示）
        try {
          const ttp = await getAllProducts(env, shop.cipher);
          applyTTInventory(agg, ttp, sheet);
        } catch (e) {
          agg.ttStock = { available: false, error: String((e && e.message) || e), code: (e && e.ttcode) || null };
        }
        agg.purchasesLog = summarizePurchases(R.sinceStr, R.untilStr);
      }
    }
    res.status(200).json({
      shop: { name: shop.name || env.store, region: shop.region || "JP" },
      range: { since: R.sinceStr, until: R.untilStr },
      fetchedAll: allOrders.length,
      snapshotInfo: lastSnapInfo,
      ...agg,
    });
  } catch (e) {
    res.status(200).json({ error: String((e && e.message) || e) });
  }
}
