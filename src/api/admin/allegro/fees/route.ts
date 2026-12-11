import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { MedusaError } from "@medusajs/framework/utils";
import { AllegroApiError } from "../../../../lib/allegro/errors";
import type { AllegroBillingEntry } from "../../../../lib/allegro/types";
import { summarizeBillingMonth } from "../../../../lib/sync/order-fees";
import { ALLEGRO_MODULE } from "../../../../modules/allegro";
import type AllegroModuleService from "../../../../modules/allegro/service";

/**
 * GET /admin/allegro/fees?month=YYYY-MM
 *
 * Everything Allegro billed in one calendar month (Polish time, as Allegro invoices
 * it), summed by fee type and split into fees with an order behind them and fees
 * without one. The second half is what no per-order figure can carry - flat monthly
 * charges - and what a profit estimate for a month Allegro has not invoiced yet needs.
 *
 * Read-only: pages `GET /billing/billing-entries`. Answers 403 when the connection was
 * granted without `allegro:api:billing:read`.
 */

const PAGE = 100;
/** 50 pages of 100: far beyond any month this plugin's sellers have; a guard, not a limit. */
const MAX_PAGES = 50;

/** UTC instant of local midnight on the 1st of a month in Europe/Warsaw. */
export const warsawMonthStart = (year: number, month: number): Date => {
  const guess = new Date(Date.UTC(year, month - 1, 1));
  const name = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Warsaw",
    timeZoneName: "longOffset",
  })
    .formatToParts(guess)
    .find((part) => part.type === "timeZoneName")?.value;
  const match = /GMT([+-])(\d{2}):(\d{2})/u.exec(name ?? "");
  const offsetMin = match
    ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]))
    : 0;
  return new Date(guess.getTime() - offsetMin * 60_000);
};

export const parseMonth = (value: unknown): { year: number; month: number } | undefined => {
  const match = /^(\d{4})-(\d{2})$/u.exec(typeof value === "string" ? value : "");
  if (!match) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? { month, year } : undefined;
};

export async function GET(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const parsed = parseMonth((req.query as Record<string, unknown>).month);
  if (!parsed) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "`month` must be YYYY-MM.");
  }
  const from = warsawMonthStart(parsed.year, parsed.month);
  const next = parsed.month === 12
    ? warsawMonthStart(parsed.year + 1, 1)
    : warsawMonthStart(parsed.year, parsed.month + 1);
  const to = new Date(next.getTime() - 1);

  const allegro = req.scope.resolve(ALLEGRO_MODULE) as AllegroModuleService;
  const client = await allegro.getClient();
  if (!client) {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "Allegro is not connected.");
  }

  const entries: AllegroBillingEntry[] = [];
  let complete = false;
  try {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { billingEntries = [] } = await client.listBillingEntries({
        limit: PAGE,
        "occurredAt.gte": from.toISOString(),
        "occurredAt.lte": to.toISOString(),
        offset: page * PAGE,
      });
      entries.push(...billingEntries);
      if (billingEntries.length < PAGE) {
        complete = true;
        break;
      }
    }
  } catch (error) {
    if (error instanceof AllegroApiError && error.isForbidden()) {
      res.status(403).json({
        message:
          "Allegro billing is not readable with this connection. Reconnect Allegro with the allegro:api:billing:read scope.",
        type: "billing_scope_missing",
      });
      return;
    }
    throw error;
  }

  res.json({
    complete,
    from: from.toISOString(),
    month: `${parsed.year}-${String(parsed.month).padStart(2, "0")}`,
    to: to.toISOString(),
    ...summarizeBillingMonth(entries),
  });
}
