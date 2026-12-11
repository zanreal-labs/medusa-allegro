import {
  estimateOrderFee,
  FEE_RECHECK_INTERVAL_MS,
  FEE_RECHECK_WINDOW_MS,
  isFeeCheckDue,
  summarizeBillingMonth,
  summarizeOrderBilling,
} from "../order-fees";

/**
 * The fee rules, held against the seller's real Allegro invoices.
 *
 * November 2026: eleven orders, invoice 00100388/PL/N/PLN/2026/11 for 192.48 gross /
 * 156.49 net. The old estimate (9.84% of each order total, read as net) said 165.41 net
 * and the payouts came in 27.07 short of it. The rules below reproduce the invoice to
 * the grosz: 165.48 of commission plus a flat 27.00 with no order behind it.
 */
const NOVEMBER_LINES = [
  "255.00", "255.00", "14.00", "255.00", "206.00", "14.00",
  "102.03", "136.00", "102.03", "136.00", "206.00",
].map((unitPrice) => ({ quantity: 1, ratePercent: 9.84, unitPrice }));

describe("estimateOrderFee", () => {
  it("reproduces November's commission from the category rate", () => {
    const fee = estimateOrderFee(NOVEMBER_LINES);
    expect(fee?.gross).toBe("165.48");
    // The rate is VAT-inclusive: the cost a VAT payer bears is the gross over 1.23.
    expect(fee?.net).toBe("134.54");
    expect(fee?.source).toBe("estimate");
  });

  it("rounds each unit's commission up to the grosz, then multiplies", () => {
    // 255.00 x 9.84% = 25.092 -> 25.10 per unit. On the order total it would be
    // ceil(100.368) = 100.37, three grosz short of what Allegro billed in October.
    expect(estimateOrderFee([{ quantity: 4, ratePercent: 9.84, unitPrice: "255.00" }])?.gross).toBe(
      "100.40",
    );
  });

  it("does not round up float noise", () => {
    // 15000 x 0.0984 is 1476.0000000000002 as a float; a plain ceil makes it 14.77.
    expect(estimateOrderFee([{ quantity: 1, ratePercent: 9.84, unitPrice: "150.00" }])?.gross).toBe(
      "14.76",
    );
  });

  it("refuses to estimate when any line has no rate or an unreadable price", () => {
    // A partial sum reads as a fee that is too low - the mistake this replaces.
    expect(
      estimateOrderFee([
        { quantity: 1, ratePercent: 9.84, unitPrice: "100.00" },
        { quantity: 1, ratePercent: undefined, unitPrice: "100.00" },
      ]),
    ).toBeUndefined();
    expect(estimateOrderFee([{ quantity: 1, ratePercent: 9.84, unitPrice: "abc" }])).toBeUndefined();
    expect(estimateOrderFee([])).toBeUndefined();
  });
});

describe("summarizeOrderBilling", () => {
  it("sums the entries by type, a charge positive and a refund negative", () => {
    const fee = summarizeOrderBilling([
      { tax: { percentage: "23" }, type: { id: "SUC", name: "Prowizja od sprzedaży" }, value: { amount: "-25.10" } },
      { tax: { percentage: "23" }, type: { id: "SUC", name: "Prowizja od sprzedaży" }, value: { amount: "-25.10" } },
      { tax: { percentage: "23" }, type: { id: "REF", name: "Zwrot prowizji" }, value: { amount: "25.10" } },
    ]);
    expect(fee).toEqual({
      breakdown: [
        { count: 1, gross: "-25.10", net: "-20.41", type_id: "REF", type_name: "Zwrot prowizji" },
        { count: 2, gross: "50.20", net: "40.82", type_id: "SUC", type_name: "Prowizja od sprzedaży" },
      ],
      gross: "25.10",
      net: "20.41",
      source: "billing",
    });
  });

  it("leaves the estimate in place while Allegro has billed nothing", () => {
    expect(summarizeOrderBilling([])).toBeUndefined();
  });

  it("books an entry without a VAT rate at its full amount", () => {
    expect(summarizeOrderBilling([{ type: { id: "X" }, value: { amount: "-1.00" } }])?.net).toBe("1.00");
  });
});

describe("summarizeBillingMonth", () => {
  it("splits the month into fees with an order and fees without one", () => {
    const month = summarizeBillingMonth([
      { order: { id: "a" }, tax: { percentage: "23" }, type: { id: "SUC", name: "Prowizja" }, value: { amount: "-165.48" } },
      { tax: { percentage: "23" }, type: { id: "FLAT", name: "Opłata stała" }, value: { amount: "-27.00" } },
      { type: { id: "?" }, value: { amount: "n/a" } },
    ]);
    expect(month.gross).toBe("192.48");
    expect(month.orders).toEqual({ gross: "165.48", net: "134.54" });
    expect(month.nonOrder.gross).toBe("27.00");
    expect(month.nonOrder.net).toBe("21.95");
    expect(month.nonOrder.byType.map((line) => line.type_id)).toEqual(["FLAT"]);
    expect(month.entries).toBe(3);
    expect(month.unreadable).toBe(1);
  });
});

describe("isFeeCheckDue", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("always looks at an order with no fee or only an estimate", () => {
    expect(isFeeCheckDue({ fee_source: null }, now)).toBe(true);
    expect(isFeeCheckDue({ fee_checked_at: now, fee_source: "estimate" }, now)).toBe(true);
  });

  it("re-reads a billed order once a day inside the refund window", () => {
    const created = ago(5 * FEE_RECHECK_INTERVAL_MS);
    expect(isFeeCheckDue({ created_at: created, fee_checked_at: ago(1000), fee_source: "billing" }, now)).toBe(false);
    expect(
      isFeeCheckDue({ created_at: created, fee_checked_at: ago(FEE_RECHECK_INTERVAL_MS), fee_source: "billing" }, now),
    ).toBe(true);
  });

  it("leaves a billed order alone after the refund window", () => {
    expect(
      isFeeCheckDue({ created_at: ago(FEE_RECHECK_WINDOW_MS + 1), fee_checked_at: null, fee_source: "billing" }, now),
    ).toBe(false);
  });
});
