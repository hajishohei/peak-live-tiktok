// 売上の定義（ダッシュボード・着地予想・月次の締め・リピート分析・事業部シート用明細で共通）。ここ以外で売上を計算しない。
//
// 正とする定義（2026-12-01 事業部の売上管理シート「R8 随時売上」I列＋J列と1円単位で一致させる）
//   売上 ＝ 商品の金額（割引後・お客様負担分） ＋ TikTok負担の商品割引
//        ＝ 注文CSVの「SKU小計（割引後）」＋「プラットフォームが資金提供を行うSKU割引」の合計
//   ・お客様が払った送料、TikTok負担の送料割引は売上に入れない（商品の売上だけを見る）
//   ・キャンセル・未払いの注文は入れない（呼び出し側で EXCLUDE により除外）
//   ・返品された明細は、その明細の売上（割引後＋TikTok負担分）をまるごと引く
//     明細の情報が取れない古い注文は「返金額 × 売上 ÷ お客様の支払額」で引く（全額返品なら0円）
//     ※返金額だけを引くとTikTok負担分が売上に残る＝2026-11に6,498円ずれた原因

export function numF(v) { const x = Number(v); return isFinite(x) ? x : 0; }
const has = (v) => v !== undefined && v !== null && v !== "";

// お客様の支払総額（送料込み）
export function orderAmount(o) { const p = o.payment || {}; return Number(p.total_amount || o.total_amount || 0) || 0; }

// 商品だけのお客様支払額。sub_total が取れない古いデータは 支払総額 − 送料 で求める
export function productPaid(o) {
  const p = o.payment || {};
  if (has(p.sub_total)) return numF(p.sub_total);
  return Math.max(0, orderAmount(o) - numF(p.shipping_fee));
}
// TikTok負担の商品割引（送料割引は含めない）
export function ttProductDiscount(o) {
  const p = o.payment || {};
  if (has(p.platform_discount)) return numF(p.platform_discount);
  // 旧スナップショット（商品＋送料の合計だけ保存）
  return numF(p.tt_funded) - numF(p.shipping_fee_platform_discount);
}
// 旧名（互換）：TikTok負担の割引（商品＋送料）
export function ttFundedDiscount(o) { const p = o.payment || {}; return numF(p.platform_discount) + numF(p.shipping_fee_platform_discount); }

// 返品前の売上。明細の元の価格・セラー割引がすべて取れる注文は明細の合計（＝CSVのSKU小計（割引後）＋TikTok負担SKU割引）で出す。
// ※ payment.sub_total ＋ platform_discount は、TikTok負担の注文クーポン（例:300円）を二重に数えるため使わない（2026-11で900円ずれた）
export function linesComplete(o) { const li = o.line_items || []; return li.length > 0 && li.every((x) => has(x.original_price)); }
export function sellerAmount(o) {
  if (linesComplete(o)) return o.line_items.reduce((a, x) => a + lineSales(x), 0);
  return productPaid(o) + ttProductDiscount(o);
}
// TikTok負担の注文クーポン（明細の platform_discount に按分されて入っている分）。事業部シートのI/J列の分け方に合わせるために使う
export function orderVoucher(o) {
  const p = o.payment || {};
  if (!linesComplete(o) || !has(p.sub_total) || !has(p.platform_discount)) return 0;
  return Math.max(0, Math.round(numF(p.sub_total) + numF(p.platform_discount) - sellerAmount(o)));
}

// 明細1件の売上（割引後＋TikTok負担分＝元の価格−セラー割引）。取れなければ null
export function lineSales(li) {
  if (!li) return null;
  if (has(li.original_price)) return Math.max(0, numF(li.original_price) - numF(li.seller_discount));
  if (has(li.sale_price) && has(li.platform_discount)) return Math.max(0, numF(li.sale_price) + numF(li.platform_discount));
  return null;
}

// 返品された明細ID（注文ID → [明細ID]）。返品APIの読み込み時に setReturnedLines で登録する
let RETURNED = {};
export function setReturnedLines(map) { RETURNED = map || {}; }
export function returnedLineIds(o) { return RETURNED[o.id] || o.returned_line_ids || []; }

// 返品・返金で売上から差し引く額
export function refundDeduction(o, refund) {
  const sa = sellerAmount(o);
  const ids = returnedLineIds(o);
  if (ids.length && Array.isArray(o.line_items)) {
    const byId = new Map(o.line_items.map((li) => [String(li.id || ""), li]));
    let sum = 0, paidLines = 0, ok = true;
    for (const id of ids) {
      const li = byId.get(String(id)); const v = lineSales(li);
      if (v == null) { ok = false; break; }
      sum += v; paidLines += numF(li.sale_price);
    }
    // 返金額が明細の支払額の半分未満なら「一部返金（お詫び等）」とみなし、明細まるごとは引かない
    const partialRefund = refund > 0 && paidLines > 0 && refund < paidLines * 0.5;
    if (ok && !partialRefund) return Math.min(sa, sum);
  }
  if (!(refund > 0)) return 0;
  const paid = productPaid(o) || orderAmount(o);
  return Math.min(sa, paid > 0 ? refund * sa / paid : refund);
}
// 返品控除後の売上
export function netSales(o, refund) { return Math.max(0, sellerAmount(o) - refundDeduction(o, refund)); }
