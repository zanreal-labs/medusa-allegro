import { evaluateSyncEligibility } from "../../../lib/sync/price-automation";
import { roundAutomationFloor } from "../../../lib/sync/money";
import { fakeCostsService } from "../../__tests__/fixtures";
import { buildBreakEvenResolver, buildFloorResolver, findMinMarginFloor } from "../pricing";

/**
 * The minimum-margin floor, against the costs plugin's own margin.
 *
 * The fake costs service mirrors `computeEconomics` from
 * `@zanreal/medusa-product-costs`, including its grosze rounding of net income, so
 * "the margin" here is exactly the number the admin margin card shows.
 */

const marginAt = async (
  costs: ReturnType<typeof fakeCostsService>,
  netCost: number,
  commissionRate: number,
  sellingPrice: number,
): Promise<number> => {
  const { marginPct } = (await costs.computeEconomics({
    commissionRate,
    netCost,
    sellingPrice,
  })) as { marginPct?: number };
  return marginPct as number;
};

/**
 * A costs module exposing the same read as the real one, but whose margin never
 * settles: `marginPct` is pinned (or absent) whatever the selling price. The real
 * product-costs module cannot do this, but the plugin supports any module with the
 * same read, and the margin search has to fail closed for one that does.
 */
const unsettledCostsService = (
  netCostBySku: Record<string, number>,
  marginPct: number | undefined,
) => {
  const base = fakeCostsService(netCostBySku);
  return {
    ...base,
    computeEconomics: async (args: Parameters<typeof base.computeEconomics>[0]) => {
      const economics = (await base.computeEconomics(args)) as Record<string, unknown>;
      return args.sellingPrice === undefined ? economics : { ...economics, marginPct };
    },
  };
};

describe("buildFloorResolver", () => {
  it("with no minimum margin, gives exactly today's break-even and no margin floor", async () => {
    const costs = fakeCostsService({ "SKU-1": 100, "SKU-2": 149.59, "SKU-3": 33.62 });
    const skus = ["SKU-1", "SKU-2", "SKU-3"];
    const breakEvenFor = await buildBreakEvenResolver(costs, skus);
    const floorFor = await buildFloorResolver(costs, skus, 0);

    for (const [sku, commission] of [
      ["SKU-1", 0.1],
      ["SKU-1", 0.15],
      ["SKU-2", 0.0984],
      ["SKU-3", 0.1],
    ] as const) {
      const inputs = await floorFor(sku, commission);
      expect(inputs.breakEvenPrice).toBe(await breakEvenFor(sku, commission));
      expect(inputs.marginFloor).toBeUndefined();
    }
  });

  it("puts the 1% floor of the reference offer at 207 PLN, where break-even is 205", async () => {
    // Net 149.59, VAT 23% -> 183.9957 gross cost; commission 9.84% of the gross price.
    // Break-even 183.9957 / 0.9016 = 204.08 -> 205. With 1%: 183.9957 / 0.8916 = 206.37.
    const costs = fakeCostsService({ "SKU-REF": 149.59 });
    const floorFor = await buildFloorResolver(costs, ["SKU-REF"], 1);

    const inputs = await floorFor("SKU-REF", 0.0984);

    expect(roundAutomationFloor(inputs.breakEvenPrice as number)).toBe(205);
    expect(inputs.marginFloor).toBe(207);
    // The admin margin card reads at least 1% at the floor, and under 1% a zloty below.
    expect(await marginAt(costs, 149.59, 0.0984, 207)).toBeGreaterThanOrEqual(0.01);
    expect(await marginAt(costs, 149.59, 0.0984, 206)).toBeLessThan(0.01);
  });

  it("finds the lowest passing whole-PLN price across a range of margins", async () => {
    const costs = fakeCostsService({ "SKU-1": 149.59 });
    for (const percent of [0.5, 1, 2.5, 7.25, 20, 33.33]) {
      const floor = (await findMinMarginFloor(costs, 149.59, 0.0984, percent, 204.08)) as number;
      const margin = percent / 100;
      expect(await marginAt(costs, 149.59, 0.0984, floor)).toBeGreaterThanOrEqual(margin);
      expect(await marginAt(costs, 149.59, 0.0984, floor - 1)).toBeLessThan(margin);
    }
  });

  it("reports an unreachable margin as an infinite floor", async () => {
    // Commission 60% plus a 45% margin is more than the whole price.
    const costs = fakeCostsService({ "SKU-1": 100 });
    const floorFor = await buildFloorResolver(costs, ["SKU-1"], 45);

    const inputs = await floorFor("SKU-1", 0.6);

    expect(inputs.marginFloor).toBe(Number.POSITIVE_INFINITY);
  });

  it("fails closed when the margin never reaches the target within the search bound", async () => {
    const costs = unsettledCostsService({ "SKU-1": 149.59 }, 0);
    const unresolved: string[] = [];
    const floorFor = await buildFloorResolver(costs, ["SKU-1"], 1, (sku) => unresolved.push(sku));

    const inputs = await floorFor("SKU-1", 0.0984);

    expect(inputs.marginFloorUnresolved).toBe(true);
    expect(inputs.marginFloor).toBeUndefined();
    expect(inputs.breakEvenPrice).toBeDefined();
    expect(unresolved).toEqual(["SKU-1"]);
  });

  it("fails closed when the costs module returns no margin at all", async () => {
    const costs = unsettledCostsService({ "SKU-1": 149.59 }, undefined);
    const unresolved: string[] = [];
    const floorFor = await buildFloorResolver(costs, ["SKU-1"], 1, (sku) => unresolved.push(sku));

    expect(await floorFor("SKU-1", 0.0984)).toMatchObject({ marginFloorUnresolved: true });
    expect(unresolved).toEqual(["SKU-1"]);
  });

  it("never runs the margin search, and so never reports it unresolved, at 0", async () => {
    const costs = unsettledCostsService({ "SKU-1": 149.59 }, 0);
    const unresolved: string[] = [];
    const floorFor = await buildFloorResolver(costs, ["SKU-1"], 0, (sku) => unresolved.push(sku));

    const inputs = await floorFor("SKU-1", 0.0984);

    expect(inputs.marginFloorUnresolved).toBeUndefined();
    expect(unresolved).toEqual([]);
  });

  it("resolves nothing without a cost or a commission", async () => {
    const costs = fakeCostsService({ "SKU-1": 100 });
    const floorFor = await buildFloorResolver(costs, ["SKU-1"], 1);

    expect(await floorFor("SKU-1", undefined)).toEqual({});
    expect(await floorFor("SKU-MISSING", 0.1)).toEqual({});
  });
});

describe("evaluateSyncEligibility with a minimum-margin floor", () => {
  const base = {
    offerLinked: true,
    offerStatus: "ACTIVE" as const,
    priceSyncEnabled: true,
    promoted: false,
  };

  it("raises the floor to the margin floor", () => {
    expect(
      evaluateSyncEligibility({ ...base, breakEvenPrice: 204.08, minMarginFloor: 207, srp: 392.37 }),
    ).toEqual({ ceiling: 392.37, eligible: true, floor: 207, promoted: false });
  });

  it("never lowers the floor below break-even", () => {
    expect(
      evaluateSyncEligibility({ ...base, breakEvenPrice: 204.08, minMarginFloor: 150, srp: 392.37 }),
    ).toMatchObject({ eligible: true, floor: 205 });
  });

  it("skips with floor-above-srp when the margin floor reaches the SRP", () => {
    expect(
      evaluateSyncEligibility({ ...base, breakEvenPrice: 204.08, minMarginFloor: 207, srp: 207 }),
    ).toEqual({ eligible: false, reason: "floor-above-srp" });
    expect(
      evaluateSyncEligibility({
        ...base,
        breakEvenPrice: 204.08,
        minMarginFloor: Number.POSITIVE_INFINITY,
        srp: 392.37,
      }),
    ).toEqual({ eligible: false, reason: "floor-above-srp" });
  });

  it("skips an unresolved margin floor instead of falling back to break-even", () => {
    expect(
      evaluateSyncEligibility({
        ...base,
        breakEvenPrice: 204.08,
        minMarginUnresolved: true,
        srp: 392.37,
      }),
    ).toEqual({ eligible: false, reason: "margin-floor-unresolved" });
  });

  it("keeps invalid-bounds for a break-even that is already at or above the SRP", () => {
    expect(
      evaluateSyncEligibility({ ...base, breakEvenPrice: 204.08, minMarginFloor: 207, srp: 200 }),
    ).toEqual({ eligible: false, reason: "invalid-bounds" });
  });
});
