import { AllegroApiError } from "../../lib/allegro/errors";
import type { MedusaContainer } from "@medusajs/framework/types";
import {
  BILLING_SCOPE_MISSING_FINDING,
  syncAllegroOrderFees,
} from "../sync-allegro-order-fees";
import { fakeAllegroService, fakeContainer } from "./fixtures";

/**
 * The fees loop's wiring: which figure ends up on each order, and how it behaves on a
 * connection that cannot read billing - today's production connection, granted before
 * the billing scope existed in the defaults.
 */

const NOW = new Date("2026-12-11T12:00:00Z");

interface Row {
  id: string;
  checkout_form_id: string;
  medusa_order_id: string | null;
  created_at: Date;
  fee_source?: string | null;
  fee_checked_at?: Date | null;
  [key: string]: unknown;
}

const order = (n: number, over: Partial<Row> = {}): Row => ({
  checkout_form_id: `form-${n}`,
  created_at: new Date("2026-12-01T10:00:00Z"),
  id: `algorder_${n}`,
  medusa_order_id: `order_${n}`,
  ...over,
});

const form = (id: string, lines: [string, string, number][], status = "READY_FOR_PROCESSING") => ({
  id,
  lineItems: lines.map(([offer, amount, quantity]) => ({
    offer: { id: offer },
    price: { amount, currency: "PLN" },
    quantity,
  })),
  status,
});

const forbidden = () =>
  new AllegroApiError({ body: { errors: [{ code: "AccessDenied" }] }, httpStatus: 403, message: "Access is denied" });

const setup = (input: {
  rows: Row[];
  billing?: Record<string, unknown[]> | "forbidden";
  billingError?: Error;
  forms?: Record<string, unknown>;
}) => {
  const billingCalls: string[] = [];
  const formCalls: string[] = [];
  const client = {
    getCheckoutForm: (id: string) => {
      formCalls.push(id);
      return Promise.resolve(input.forms?.[id]);
    },
    listBillingEntries: (params: { "order.id"?: string }) => {
      billingCalls.push(params["order.id"] ?? "");
      if (input.billingError) {
        return Promise.reject(input.billingError);
      }
      if (input.billing === "forbidden") {
        return Promise.reject(forbidden());
      }
      return Promise.resolve({ billingEntries: input.billing?.[params["order.id"] ?? ""] ?? [] });
    },
  };
  const rows = input.rows.map((row) => ({ ...row }));
  const allegro = {
    ...fakeAllegroService({
      categories: [{ category_id: "258224", commission_rate: "9.84", id: "rate_1", promoted_commission_rate: null }],
      client,
      offers: [
        { category_id: "258224", id: "o1", offer_id: "111", promoted: false, sku: "A" },
        { category_id: "999", id: "o2", offer_id: "222", promoted: false, sku: "B" },
      ],
    }),
    listAllegroOrders: () => Promise.resolve(rows.map((row) => ({ ...row }))),
    updateAllegroOrders: (patches: (Record<string, unknown> & { id: string })[]) => {
      for (const patch of patches) {
        const index = rows.findIndex((row) => row.id === patch.id);
        rows[index] = { ...rows[index], ...patch } as Row;
      }
      return Promise.resolve(patches);
    },
  };
  const logs: string[] = [];
  const container = fakeContainer({ allegro: allegro as never, logs }) as unknown as MedusaContainer;
  return { allegro, billingCalls, container, formCalls, logs, rows };
};

describe("syncAllegroOrderFees", () => {
  it("stores the billed fee when Allegro has billed the order, and estimates otherwise", async () => {
    const { container, rows } = setup({
      billing: {
        "form-1": [
          { order: { id: "form-1" }, tax: { percentage: "23" }, type: { id: "SUC", name: "Prowizja" }, value: { amount: "-25.10" } },
        ],
      },
      forms: { "form-2": form("form-2", [["111", "255.00", 4]]) },
      rows: [order(1), order(2)],
    });

    const result = await syncAllegroOrderFees(container, NOW);

    expect(result).toMatchObject({ billed: 1, billingReadable: true, due: 2, estimated: 1 });
    expect(rows[0]).toMatchObject({ fee_gross: "25.10", fee_net: "20.41", fee_source: "billing" });
    expect(rows[1]).toMatchObject({ fee_gross: "100.40", fee_net: "81.63", fee_source: "estimate" });
  });

  it("replaces an estimate once Allegro bills the order", async () => {
    const { container, formCalls, rows } = setup({
      billing: { "form-1": [{ tax: { percentage: "23" }, type: { id: "SUC" }, value: { amount: "-13.67" } }] },
      rows: [order(1, { fee_gross: "13.66", fee_source: "estimate" })],
    });
    await syncAllegroOrderFees(container, NOW);
    expect(rows[0]).toMatchObject({ fee_gross: "13.67", fee_source: "billing" });
    expect(formCalls).toEqual([]);
  });

  it("keeps estimating on a connection without the billing scope, asking billing once per run", async () => {
    const { allegro, billingCalls, container, rows } = setup({
      billing: "forbidden",
      forms: {
        "form-1": form("form-1", [["111", "150.00", 1]]),
        "form-2": form("form-2", [["111", "14.00", 1]]),
      },
      rows: [order(1), order(2), order(3, { fee_gross: "1.00", fee_source: "estimate" })],
    });

    const result = await syncAllegroOrderFees(container, NOW);

    expect(billingCalls).toHaveLength(1);
    expect(result).toMatchObject({ billingReadable: false, estimated: 2, unchanged: 1 });
    expect(rows.map((row) => row.fee_gross)).toEqual(["14.76", "1.38", "1.00"]);
    const state = allegro.states.get("fees");
    expect(state?.last_finding).toBe(BILLING_SCOPE_MISSING_FINDING);
  });

  it("writes no fee when a line's category has no rate, and a zero for a cancelled form", async () => {
    const { container, rows } = setup({
      forms: {
        "form-1": form("form-1", [["111", "100.00", 1], ["222", "100.00", 1]]),
        "form-2": form("form-2", [["111", "100.00", 1]], "CANCELLED"),
      },
      rows: [order(1), order(2)],
    });

    const result = await syncAllegroOrderFees(container, NOW);

    expect(result).toMatchObject({ estimated: 1, noRate: 1 });
    expect(rows[0].fee_source).toBeUndefined();
    expect(rows[0].fee_checked_at).toEqual(NOW);
    expect(rows[1]).toMatchObject({ fee_gross: "0.00", fee_source: "estimate" });
  });

  it("stops on an outage instead of failing every order one by one", async () => {
    const { billingCalls, container } = setup({
      billingError: new AllegroApiError({ httpStatus: 503, message: "down" }),
      rows: [order(1), order(2), order(3)],
    });
    const result = await syncAllegroOrderFees(container, NOW);
    expect(billingCalls).toHaveLength(1);
    expect(result.error).toBeDefined();
    expect(result.failed).toBe(0);
  });

  it("skips orders that never produced a Medusa order", async () => {
    const { billingCalls, container } = setup({ rows: [order(1, { medusa_order_id: null })] });
    const result = await syncAllegroOrderFees(container, NOW);
    expect(result.due).toBe(0);
    expect(billingCalls).toEqual([]);
  });
});
