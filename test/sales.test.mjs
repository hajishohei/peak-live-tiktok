// 売上の定義のテスト。実行: node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import { sellerAmount, netSales, refundDeduction } from "../lib/sales.js";

const order = (paid, tt) => ({ payment: { total_amount: paid, tt_funded: tt } });

test("TikTok負担クーポンは自社の売上に入る", () => {
  assert.equal(sellerAmount(order(8675, 1138)), 9813);
});
test("全額返品なら、クーポン分も含めて売上は0円（2026-11の6,498円ずれの再発防止）", () => {
  assert.equal(netSales(order(8675, 1138), 8675), 0);
});
test("一部返品は、返金の割合でクーポン分も引く", () => {
  // 2商品の注文（支払4,302円・クーポン478円）のうち1商品（2,151円）を返品
  assert.equal(Math.round(refundDeduction(order(4302, 478), 2151)), 2390);
  assert.equal(Math.round(netSales(order(4302, 478), 2151)), 2390);
});
test("返金なしなら売上はそのまま", () => {
  assert.equal(netSales(order(5000, 300), 0), 5300);
});
test("返金が支払額を超えても売上はマイナスにならない", () => {
  assert.equal(netSales(order(1000, 100), 5000), 0);
});

// ===== 2026-12-01 事業部シート（I列＋J列）に定義を揃えた分 =====
import { setReturnedLines } from "../lib/sales.js";
const full = (o) => ({ id: o.id || "x", payment: o.payment, line_items: o.line_items || [] });

test("お客様が払った送料・TikTok負担の送料割引は売上に入れない", () => {
  const o = full({ payment: { total_amount: 6480, sub_total: 5500, shipping_fee: 980, platform_discount: 600, shipping_fee_platform_discount: 200 } });
  assert.equal(sellerAmount(o), 6100); // 5,500 + 600
});
test("sub_totalが無い古いデータは 支払総額−送料 で商品分を出す", () => {
  const o = full({ payment: { total_amount: 6480, shipping_fee: 980, platform_discount: 600 } });
  assert.equal(sellerAmount(o), 6100);
});
test("TikTok負担の注文割引（300円）も売上に入る＝SKU小計（割引後）＋SKU割引と一致", () => {
  // CSV: SKU小計（割引後）10,917、PF SKU割引 0、注文割引300 → お客様支払 10,617
  const o = full({ payment: { total_amount: 10617, sub_total: 10617, shipping_fee: 0, platform_discount: 300 } });
  assert.equal(sellerAmount(o), 10917);
});
test("返品された明細は、その明細の売上をまるごと引く（明細単位・2026-11の部分返品）", () => {
  // オーバーサイズニット 3,274+768 を返品、フリルスリーブニット 4,517+1,060 は残る
  const o = full({ id: "587318563370534675",
    payment: { total_amount: 7791, sub_total: 7791, shipping_fee: 0, platform_discount: 1828 },
    line_items: [
      { id: "L1", sale_price: 3274, original_price: 4043, seller_discount: 1, platform_discount: 768 },
      { id: "L2", sale_price: 4517, original_price: 5578, seller_discount: 1, platform_discount: 1060 },
    ] });
  setReturnedLines({ "587318563370534675": ["L1"] });
  assert.equal(refundDeduction(o, 3274), 4042);
  assert.equal(netSales(o, 3274), 5577);
  setReturnedLines({});
});
test("返金額が明細の半分未満（お詫びの一部返金など）は明細まるごとは引かない", () => {
  const o = full({ id: "p1", payment: { total_amount: 5000, sub_total: 5000, platform_discount: 500 },
    line_items: [{ id: "A", sale_price: 5000, original_price: 5500, seller_discount: 0, platform_discount: 500 }] });
  setReturnedLines({ p1: ["A"] });
  assert.equal(refundDeduction(o, 1000), 1100); // 1,000 × 5,500 ÷ 5,000
  setReturnedLines({});
});

// ===== 2026-12-01 実データ確認で見つかった分 =====
import { orderVoucher } from "../lib/sales.js";
test("明細が取れる注文は明細の合計で出す（TikTok負担の注文クーポン300円を二重に数えない）", () => {
  // 実データ 587451069812147784：CSV SKU小計（割引後）2,290、PF SKU割引 0、注文クーポン300 → 売上 2,290
  // API：明細 original 3,982・セラー割引1,692・PF 300（クーポン按分）、payment sub_total 2,290・platform_discount 300
  const o = { id: "v1", payment: { total_amount: 1990, sub_total: 2290, platform_discount: 300 },
    line_items: [{ id: "a", original_price: 3982, seller_discount: 1692, platform_discount: 300, sale_price: 1990 }] };
  assert.equal(sellerAmount(o), 2290);
  assert.equal(orderVoucher(o), 300);
});
