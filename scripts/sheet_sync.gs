// 在庫管理シート → PeaK TOKYO ダッシュボード 自動送信（Google Apps Script）
// 置き場所: 「BC choice 在庫管理表（API連携用）」→ 拡張機能 → Apps Script
// 準備: プロジェクトの設定 → スクリプト プロパティ に SHEET_SYNC_KEY（Cloudflare の同名シークレットと同じ値）
// 初回だけ setupDashboardSync() を実行 → 1時間ごとに pushToDashboard() が動く
const PEAK_DASH_URL = "https://peak-live-tiktok.harbor-live.workers.dev/api/sheet_sync";

function pushToDashboard() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const table = (name) => {
    const v = ss.getSheetByName(name).getDataRange().getValues();
    const head = v.shift().map(String);
    return { col: (h) => { const i = head.indexOf(h); if (i < 0) throw new Error(name + " に列「" + h + "」がありません"); return i; }, rows: v };
  };
  const m = table("商品マスター");
  const mSku = m.col("SKUコード"), mProd = m.col("商品コード"), mPrice = m.col("販売価格");
  const master = {};
  m.rows.forEach((r) => { if (r[mSku]) master[String(r[mSku])] = r; });

  const z = table("現在庫一覧");
  const c = {
    sku: z.col("SKUコード"), name: z.col("商品名"), color: z.col("カラー"), size: z.col("サイズ"),
    stock: z.col("帳簿在庫数"), cost: z.col("基準仕入単価"), value: z.col("帳簿在庫金額"), status: z.col("在庫状況"),
  };
  const rows = [];
  z.rows.forEach((r) => {
    const sku = String(r[c.sku] || "").trim();
    if (!sku) return;
    const mr = master[sku] || [];
    rows.push([sku, String(mr[mProd] || ""), r[c.name], r[c.color], r[c.size], r[c.cost], mr[mPrice] || "", r[c.stock], r[c.value], r[c.status]]);
  });

  const key = PropertiesService.getScriptProperties().getProperty("SHEET_SYNC_KEY");
  if (!key) throw new Error("スクリプト プロパティ SHEET_SYNC_KEY が未設定です");
  const res = UrlFetchApp.fetch(PEAK_DASH_URL, {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    headers: { "x-sync-key": key },
    payload: JSON.stringify({ updatedAt: Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy-MM-dd'T'HH:mm"), rows: rows }),
  });
  Logger.log(res.getResponseCode() + " " + res.getContentText());
  if (res.getResponseCode() !== 200) throw new Error("送信失敗: " + res.getContentText());
}

function setupDashboardSync() {
  ScriptApp.getProjectTriggers().forEach((t) => { if (t.getHandlerFunction() === "pushToDashboard") ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("pushToDashboard").timeBased().everyHours(1).create();
  pushToDashboard();
}
