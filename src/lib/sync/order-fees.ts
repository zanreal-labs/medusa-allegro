/**
 * What Allegro charges for one order: the estimate before Allegro has billed it, and the
 * real figure once it has.
 *
 * Pure on purpose. The workflow in `src/workflows/sync-allegro-order-fees.ts` only feeds
 * these functions and stores what they return, so every rule below is tested here
 * without a container or a network.
 *
 * The rules were fitted to four months of the seller's own Allegro fee invoices
 * (Aug-Nov 2026), and they matched every month to the grosz:
 *
 * - **The category rate is VAT-inclusive.** The 9.84% Allegro publishes for the
 *   antivirus category is 8% plus 23% VAT. Rate x price is therefore the GROSS fee, the
 *   amount that leaves the Allegro balance; the cost a VAT payer actually bears is that
 *   divided by 1.23. Reading the rate as net overstated the commission by 23%.
 * - **Commission is per unit, rounded UP to the grosz**, then multiplied by the
 *   quantity. Four units at 255.00 cost 4 x 25.10, not ceil(1020.00 x 9.84%) = 100.37.
 * - **Not every fee belongs to an order.** Allegro also bills a flat amount per month
 *   with no order behind it. No per-order figure can carry it; it is visible only in
 *   the billing entries without an `order.id` (see `summarizeBillingMonth`).
 */

/** VAT Allegro adds to its fees for a Polish VAT payer. */
export const ALLEGRO_FEE_VAT_PERCENT = 23;

/** One order's Allegro fees, both ways round. Amounts are decimal strings, a cost is positive. */
export interface OrderFee {
  gross: string;
  net: string;
  /** `estimate` until Allegro has billed the order, `billing` once it has. */
  source: "estimate" | "billing";
  breakdown: FeeBreakdownLine[];
}

/** One fee type on an order or in a month. */
export interface FeeBreakdownLine {
  /** Allegro billing type id (`SUC` is the sale commission); `SUC` for the estimate too. */
  type_id: string;
  type_name: string;
  gross: string;
  net: string;
  /** Billing entries summed into this line. */
  count: number;
}

/** The parts of an Allegro billing entry the fee figures use. */
export interface BillingEntryLike {
  type?: { id?: string; name?: string };
  value?: { amount?: string; currency?: string };
  tax?: { percentage?: string; annotation?: string };
  order?: { id?: string };
}

const toGrosz = (amount: string | undefined): number | undefined => {
  if (typeof amount !== "string" || !/^[+-]?\d+(\.\d{1,2})?$/u.test(amount.trim())) {
    return undefined;
  }
  const [whole, fraction = ""] = amount.trim().replace(/^[+-]/u, "").split(".");
  const grosz = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return amount.trim().startsWith("-") ? -grosz : grosz;
};

const fromGrosz = (grosz: number): string => {
  const sign = grosz < 0 ? "-" : "";
  const abs = Math.abs(grosz);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};

/**
 * Gross grosz to net grosz, at a VAT percentage.
 *
 * Integer arithmetic so 192.48 at 23% is 156.49, the figure on Allegro's invoice,
 * rather than whatever a float division rounds to on a bad day.
 */
const netOf = (grossGrosz: number, vatPercent: number): number =>
  vatPercent > 0 ? Math.round((grossGrosz * 100) / (100 + vatPercent)) : grossGrosz;

/**
 * A percentage (9.84) as an integer number of millionths (98 400), so the per-unit
 * ceiling never trips on float noise: 150.00 x 9.84% must be 14.76, and as a float it
 * is 14.760000000000002, which a plain `Math.ceil` turns into 14.77.
 */
const toMicros = (percent: number): number => Math.round(percent * 10_000);

/** One sold line, for the estimate. */
export interface EstimateLine {
  /** Unit price the buyer paid, decimal string as Allegro sends it. */
  unitPrice: string;
  quantity: number;
  /** The VAT-inclusive commission percentage for the offer's category (9.84 for 9.84%). */
  ratePercent?: number;
}

/**
 * The commission Allegro will charge for these lines, or undefined when any line has
 * no rate or an unreadable price.
 *
 * Undefined rather than a partial sum: a fee estimate missing a line reads as a fee
 * that is too low, which is the exact mistake this module exists to stop making.
 */
export const estimateOrderFee = (
  lines: readonly EstimateLine[],
  vatPercent: number = ALLEGRO_FEE_VAT_PERCENT,
): OrderFee | undefined => {
  if (lines.length === 0) {
    return undefined;
  }
  let gross = 0;
  for (const line of lines) {
    const unit = toGrosz(line.unitPrice);
    if (
      unit === undefined ||
      line.ratePercent === undefined ||
      !Number.isFinite(line.ratePercent) ||
      line.ratePercent < 0 ||
      !Number.isInteger(line.quantity) ||
      line.quantity < 0
    ) {
      return undefined;
    }
    const perUnit = Math.ceil((unit * toMicros(line.ratePercent)) / 1_000_000);
    gross += perUnit * line.quantity;
  }
  const net = netOf(gross, vatPercent);
  return {
    breakdown: [
      { count: lines.length, gross: fromGrosz(gross), net: fromGrosz(net), type_id: "SUC", type_name: "Prowizja od sprzedaży (szacunek)" },
    ],
    gross: fromGrosz(gross),
    net: fromGrosz(net),
    source: "estimate",
  };
};

/** Sum billing entries by type. A charge is positive, a refund of a fee negative. */
const sumByType = (entries: readonly BillingEntryLike[]) => {
  const byType = new Map<string, { name: string; gross: number; net: number; count: number }>();
  let gross = 0;
  let net = 0;
  let unreadable = 0;
  for (const entry of entries) {
    const amount = toGrosz(entry.value?.amount);
    if (amount === undefined) {
      unreadable += 1;
      continue;
    }
    // Allegro books a charge as a negative movement on the seller's balance.
    const cost = -amount;
    const vat = Number.parseFloat(entry.tax?.percentage ?? "");
    const costNet = Number.isFinite(vat) ? netOf(cost, vat) : cost;
    const id = entry.type?.id ?? "?";
    const line = byType.get(id) ?? { count: 0, gross: 0, name: entry.type?.name ?? id, net: 0 };
    line.gross += cost;
    line.net += costNet;
    line.count += 1;
    byType.set(id, line);
    gross += cost;
    net += costNet;
  }
  const breakdown: FeeBreakdownLine[] = [...byType.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, line]) => ({
      count: line.count,
      gross: fromGrosz(line.gross),
      net: fromGrosz(line.net),
      type_id: id,
      type_name: line.name,
    }));
  return { breakdown, gross, net, unreadable };
};

/**
 * The real fee for one order, from its billing entries; undefined while Allegro has
 * billed nothing for it yet (so the estimate stays).
 */
export const summarizeOrderBilling = (
  entries: readonly BillingEntryLike[],
): OrderFee | undefined => {
  if (entries.length === 0) {
    return undefined;
  }
  const { breakdown, gross, net } = sumByType(entries);
  return { breakdown, gross: fromGrosz(gross), net: fromGrosz(net), source: "billing" };
};

/** A month of billing, split into what belongs to orders and what does not. */
export interface BillingMonthSummary {
  gross: string;
  net: string;
  entries: number;
  byType: FeeBreakdownLine[];
  /** Fees with an order behind them (commission and its refunds, mostly). */
  orders: { gross: string; net: string };
  /** Fees with no order: the flat monthly charges a per-order figure can never carry. */
  nonOrder: { gross: string; net: string; byType: FeeBreakdownLine[] };
  /** Entries whose amount could not be read; nonzero means the totals are short. */
  unreadable: number;
}

export const summarizeBillingMonth = (
  entries: readonly BillingEntryLike[],
): BillingMonthSummary => {
  const all = sumByType(entries);
  const linked = sumByType(entries.filter((entry) => entry.order?.id));
  const unlinked = sumByType(entries.filter((entry) => !entry.order?.id));
  return {
    byType: all.breakdown,
    entries: entries.length,
    gross: fromGrosz(all.gross),
    net: fromGrosz(all.net),
    nonOrder: { byType: unlinked.breakdown, gross: fromGrosz(unlinked.gross), net: fromGrosz(unlinked.net) },
    orders: { gross: fromGrosz(linked.gross), net: fromGrosz(linked.net) },
    unreadable: all.unreadable,
  };
};

/** How long after the sale a billed order is still re-read: fee refunds follow returns. */
export const FEE_RECHECK_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
/** How often a billed order inside that window is re-read. */
export const FEE_RECHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an order's fee should be looked at on this run.
 *
 * - No fee yet: always.
 * - An estimate: always while billing is readable, since the real figure replaces it.
 * - Billed: once a day for 60 days, to pick up a commission refund after a return.
 */
export const isFeeCheckDue = (
  row: { fee_source?: string | null; fee_checked_at?: Date | string | null; created_at?: Date | string | null },
  now: Date,
): boolean => {
  if (!row.fee_source) {
    return true;
  }
  if (row.fee_source !== "billing") {
    return true;
  }
  const created = row.created_at ? new Date(row.created_at).getTime() : Number.NaN;
  if (Number.isFinite(created) && now.getTime() - created > FEE_RECHECK_WINDOW_MS) {
    return false;
  }
  const checked = row.fee_checked_at ? new Date(row.fee_checked_at).getTime() : 0;
  return now.getTime() - checked >= FEE_RECHECK_INTERVAL_MS;
};
