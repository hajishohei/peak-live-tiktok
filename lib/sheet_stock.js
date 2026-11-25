// 在庫管理シート（BC choice 在庫管理表）から届いた原価・帳簿在庫を KV に保存／読み出す。
// シート側の Apps Script が1時間ごとに POST /api/sheet_sync で送ってくる（api/sheet_sync.js）。
// SKUコード = TikTok の sku_id、商品コード = TikTok の product_id。
import { env } from "cloudflare:workers";

export const SHEET_KEY = "sheet-inventory.json";
// 行の並び（KV容量節約のため配列で持つ）
export const COLS = ["sku", "product", "name", "color", "size", "cost", "price", "bookStock", "bookValue", "status"];

let mem = null; // { at, idx }
const TTL_MS = 5 * 60 * 1000;

export function normName(s) {
  return String(s || "").replace(/[\s　]/g, "").toLowerCase();
}

function buildIndex(doc) {
  const bySku = new Map();
  const byProduct = new Map(); // product_id -> { costs:[], bookStock, bookValue }
  const byName = new Map();    // 正規化商品名 -> 同上（古い注文に product_id が無いときの予備）
  for (const r of (doc && doc.rows) || []) {
    const o = {};
    COLS.forEach((c, i) => { o[c] = r[i]; });
    if (!o.sku) continue;
    bySku.set(String(o.sku), o);
    for (const [m, k] of [[byProduct, String(o.product || "")], [byName, normName(o.name)]]) {
      if (!k) continue;
      const g = m.get(k) || { costs: [], bookStock: 0, bookValue: 0, skus: 0 };
      if (o.cost > 0) g.costs.push(o.cost);
      g.bookStock += Number(o.bookStock) || 0;
      g.bookValue += Number(o.bookValue) || 0;
      g.skus += 1;
      m.set(k, g);
    }
  }
  const avg = (g) => (g.costs.length ? Math.round(g.costs.reduce((a, b) => a + b, 0) / g.costs.length) : null);
  for (const m of [byProduct, byName]) for (const g of m.values()) g.cost = avg(g);
  return { bySku, byProduct, byName, updatedAt: (doc && doc.updatedAt) || null, count: bySku.size };
}

const EMPTY = buildIndex(null);

export async function loadSheetIndex() {
  if (mem && Date.now() - mem.at < TTL_MS) return mem.idx;
  let idx = EMPTY;
  try {
    const doc = env && env.DATA ? await env.DATA.get(SHEET_KEY, { type: "json" }) : null;
    if (doc) idx = buildIndex(doc);
  } catch (e) { /* 読めなければ全件推定にフォールバック */ }
  mem = { at: Date.now(), idx };
  return idx;
}

export async function saveSheetDoc(doc) {
  await env.DATA.put(SHEET_KEY, JSON.stringify(doc));
  mem = null;
}
