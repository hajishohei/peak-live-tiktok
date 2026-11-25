// 在庫管理シート → ダッシュボードの受け口: /api/sheet_sync
// POST(JSON): { key, updatedAt, rows:[[sku, product, name, color, size, cost, price, bookStock, bookValue, status], ...] }
//   シートの Apps Script（scripts/sheet_sync.gs）が1時間ごとに送る。Basic認証の対象外なので SHEET_SYNC_KEY 必須。
// GET: 保存状況（件数・更新時刻）だけを返す。ダッシュボードのBasic認証 か key が必要。
import { COLS, SHEET_KEY, saveSheetDoc } from "../lib/sheet_stock.js";
import { env } from "cloudflare:workers";

const num = (v) => {
  const n = Number(String(v == null ? "" : v).replace(/[¥,\s円]/g, ""));
  return isFinite(n) ? n : 0;
};

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  const need = process.env.SHEET_SYNC_KEY;
  let p = req.method === "POST" ? req.body : req.query;
  if (typeof p === "string") { try { p = JSON.parse(p); } catch (e) { p = {}; } }
  p = p || {};
  const keyOk = !!need && String(p.key || req.headers["x-sync-key"] || "") === String(need);
  if (!keyOk && !(req.method === "GET" && req.dashAuthed)) {
    res.status(401).json({ ok: false, error: need ? "認証キーが違います" : "SHEET_SYNC_KEY が未設定です" });
    return;
  }
  if (req.method === "GET") {
    const doc = await env.DATA.get(SHEET_KEY, { type: "json" });
    const rows = (doc && doc.rows) || [];
    const ci = COLS.indexOf("cost"), pi = COLS.indexOf("price");
    res.status(200).json({
      ok: true, updatedAt: doc ? doc.updatedAt : null, receivedAt: doc ? doc.receivedAt : null, skus: rows.length,
      withCost: rows.filter((r) => r[ci] > 0).length,
      costIsHalfPrice: rows.filter((r) => r[ci] > 0 && r[pi] > 0 && Math.abs(r[ci] * 2 - r[pi]) <= 1).length,
    });
    return;
  }
  if (req.method !== "POST" || !Array.isArray(p.rows)) {
    res.status(400).json({ ok: false, error: "POST で rows を送ってください" });
    return;
  }
  const rows = [];
  for (const r of p.rows) {
    if (!Array.isArray(r) || !r[0]) continue;
    rows.push([String(r[0]).trim(), String(r[1] || "").trim(), String(r[2] || ""), String(r[3] || ""), String(r[4] || ""),
      num(r[5]), num(r[6]), num(r[7]), num(r[8]), String(r[9] || "")]);
  }
  if (!rows.length) { res.status(400).json({ ok: false, error: "rows が空です" }); return; }
  await saveSheetDoc({ updatedAt: p.updatedAt || null, receivedAt: new Date().toISOString(), cols: COLS, rows });
  res.status(200).json({ ok: true, skus: rows.length });
}
