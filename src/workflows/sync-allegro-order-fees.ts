import type { MedusaContainer } from "@medusajs/framework/types";
import type { AllegroClient } from "../lib/allegro/client";
import { AllegroApiError, describeError } from "../lib/allegro/errors";
import type { AllegroCheckoutForm } from "../lib/allegro/types";
import {
  estimateOrderFee,
  isFeeCheckDue,
  type OrderFee,
  summarizeOrderBilling,
} from "../lib/sync/order-fees";
import { ALLEGRO_SYNC_PROVIDERS } from "../modules/allegro/service";
import type AllegroModuleService from "../modules/allegro/service";
import { buildCategoryRates, resolveCommissionFraction } from "./lib/pricing";
import { runUnderSyncClaim } from "./lib/run";

/**
 * The real Allegro fee on each order, replacing the estimate once Allegro has billed it.
 *
 * Why it exists: the estimate everything downstream used (category rate x what the buyer
 * paid) disagreed with Allegro's invoices every month. See `src/lib/sync/order-fees.ts`
 * for the rules the estimate now follows; this loop stores, per Allegro order:
 *
 * - `fee_source = "billing"` and the summed billing entries once
 *   `GET /billing/billing-entries?order.id=...` returns any - the real figure;
 * - `fee_source = "estimate"` before that, from the checkout form's lines and the
 *   category rates.
 *
 * Read-only on Allegro: two GETs per order at most. Billing needs the
 * `allegro:api:billing:read` scope. A connection made without it gets 403 on the first
 * read; the loop then keeps estimating, says so in its finding, and stops asking for the
 * rest of the run rather than collecting one 403 per order.
 */

/** Orders handled per run. Hourly runs, so a backlog of a few hundred clears in a day. */
export const FEES_BATCH = 50;
/** Orders older than this are left alone: their fee is final by now. */
export const FEES_ORDER_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

export const BILLING_SCOPE_MISSING_FINDING =
  "Allegro billing is not readable with this connection (403): fees stay estimates. Reconnect Allegro with the allegro:api:billing:read scope to store the real fee per order.";

export interface FeesSyncResult {
  skipped?: string;
  due: number;
  billed: number;
  estimated: number;
  unchanged: number;
  noRate: number;
  failed: number;
  billingReadable: boolean;
  error?: string;
}

interface OrderRow {
  id: string;
  checkout_form_id: string;
  medusa_order_id?: string | null;
  derived_status?: string | null;
  fee_source?: string | null;
  fee_checked_at?: Date | string | null;
  created_at?: Date | string | null;
}

/** No fee first, then estimates, then billed orders: the most useful work goes first. */
const rank = (row: OrderRow): number =>
  !row.fee_source ? 0 : row.fee_source === "estimate" ? 1 : 2;

const ZERO_FEE: OrderFee = { breakdown: [], gross: "0.00", net: "0.00", source: "estimate" };

/** The estimate for one checkout form, from the offers' categories and their rates. */
const estimateForForm = (
  form: AllegroCheckoutForm,
  offers: Map<string, { category_id?: string | null; promoted?: boolean | null }>,
  rates: ReturnType<typeof buildCategoryRates>,
): OrderFee | undefined => {
  if (form.status === "CANCELLED") {
    return ZERO_FEE;
  }
  return estimateOrderFee(
    (form.lineItems ?? []).map((line) => {
      const offer = line.offer?.id ? offers.get(line.offer.id) : undefined;
      const fraction = resolveCommissionFraction(
        rates,
        offer?.category_id,
        offer?.promoted === null ? undefined : offer?.promoted,
      );
      return {
        quantity: line.quantity ?? 0,
        ratePercent: fraction === undefined ? undefined : fraction * 100,
        unitPrice: line.price?.amount ?? "",
      };
    }),
  );
};

export const syncAllegroOrderFees = async (
  container: MedusaContainer,
  now: Date = new Date(),
): Promise<FeesSyncResult> => {
  const result: FeesSyncResult = {
    billed: 0,
    billingReadable: true,
    due: 0,
    estimated: 0,
    failed: 0,
    noRate: 0,
    unchanged: 0,
  };

  const run = await runUnderSyncClaim(container, ALLEGRO_SYNC_PROVIDERS.FEES, async (ctx) => {
    const allegro = ctx.allegro as AllegroModuleService;
    const client = ctx.client as AllegroClient;
    const since = new Date(now.getTime() - FEES_ORDER_WINDOW_MS);

    const rows = (await allegro.listAllegroOrders(
      { created_at: { $gte: since }, medusa_order_id: { $ne: null } },
      { take: 2000 },
    )) as OrderRow[];
    const due = rows
      .filter((row) => row.medusa_order_id && isFeeCheckDue(row, now))
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, FEES_BATCH);
    result.due = due.length;

    let context:
      | {
          offers: Map<string, { category_id?: string | null; promoted?: boolean | null }>;
          rates: ReturnType<typeof buildCategoryRates>;
        }
      | undefined;
    const estimateContext = async (form: AllegroCheckoutForm) => {
      const offerIds = (form.lineItems ?? [])
        .map((line) => line.offer?.id)
        .filter((id): id is string => Boolean(id));
      if (!context) {
        context = {
          offers: new Map(),
          rates: buildCategoryRates(
            (await allegro.listAllegroCategoryRates({})) as Record<string, unknown>[],
          ),
        };
      }
      const missing = offerIds.filter((id) => !context?.offers.has(id));
      if (missing.length > 0) {
        const offerRows = (await allegro.listAllegroOffers({ offer_id: missing })) as {
          offer_id?: string | null;
          category_id?: string | null;
          promoted?: boolean | null;
        }[];
        for (const offer of offerRows) {
          if (offer.offer_id) {
            context.offers.set(offer.offer_id, offer);
          }
        }
      }
      return context;
    };

    const updates: Record<string, unknown>[] = [];
    let stopError: string | undefined;
    for (const row of due) {
      if (!(await ctx.heartbeat())) {
        break;
      }
      try {
        let fee: OrderFee | undefined;
        if (result.billingReadable) {
          try {
            const page = await client.listBillingEntries({
              limit: 100,
              "order.id": row.checkout_form_id,
            });
            fee = summarizeOrderBilling(page.billingEntries ?? []);
          } catch (error) {
            if (error instanceof AllegroApiError && error.isForbidden()) {
              result.billingReadable = false;
            } else {
              throw error;
            }
          }
        }
        if (fee) {
          result.billed += 1;
        } else if (row.fee_source) {
          // Already estimated or billed and nothing new from Allegro: the stored figure stands.
          result.unchanged += 1;
          updates.push({ fee_checked_at: now, id: row.id });
          continue;
        } else {
          const form = await client.getCheckoutForm(row.checkout_form_id);
          const { offers, rates } = await estimateContext(form);
          fee = estimateForForm(form, offers, rates);
          if (!fee) {
            result.noRate += 1;
            updates.push({ fee_checked_at: now, id: row.id });
            continue;
          }
          result.estimated += 1;
        }
        updates.push({
          fee_breakdown: fee.breakdown,
          fee_checked_at: now,
          fee_gross: fee.gross,
          fee_net: fee.net,
          fee_source: fee.source,
          id: row.id,
        });
      } catch (error) {
        if (error instanceof AllegroApiError && error.isSystemic()) {
          // Allegro is down or the connection is dead: every remaining order would fail the
          // same way, so stop and keep what was learned so far.
          stopError = describeError(error);
          break;
        }
        result.failed += 1;
        ctx.logger.warn(
          `[allegro-fees] order ${row.checkout_form_id}: ${describeError(error)}`,
        );
      }
    }

    if (updates.length > 0) {
      await allegro.updateAllegroOrders(updates);
    }
    if (stopError) {
      result.error = stopError;
    }
    return {
      outcome: {
        counts: { ...result },
        finding: result.billingReadable ? null : BILLING_SCOPE_MISSING_FINDING,
        lastError: stopError ?? (result.failed > 0 ? `${result.failed} order(s) failed` : null),
        status: stopError || result.failed > 0 ? "error" : "ok",
      },
      value: undefined,
    };
  });

  if (!run.ran) {
    return { ...result, skipped: run.skip.reason };
  }
  return result;
};
