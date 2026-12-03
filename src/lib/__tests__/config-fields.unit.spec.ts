import { CONFIG_FIELDS, numberFieldError, resolveEffectiveConfigValue } from "../config-fields";

describe("resolveEffectiveConfigValue", () => {
  it("prefers the environment lock over everything else", () => {
    // The lock is a HARD override, mirroring the runtime toggles: an operator pinning
    // `marketplaceId` or `salesChannelId` against an admin mistake must win outright.
    expect(resolveEffectiveConfigValue("locked", "persisted", "default")).toBe("locked");
  });

  it("falls back to the persisted value when no lock is set", () => {
    expect(resolveEffectiveConfigValue(undefined, "persisted", "default")).toBe("persisted");
  });

  it("falls back to the medusa-config default when neither a lock nor a persisted value is set", () => {
    expect(resolveEffectiveConfigValue(undefined, null, "default")).toBe("default");
    expect(resolveEffectiveConfigValue(undefined, undefined, "default")).toBe("default");
  });

  it("reads a cleared persisted value (null) the same as one never written (undefined)", () => {
    expect(resolveEffectiveConfigValue(undefined, null, "default")).toBe(
      resolveEffectiveConfigValue(undefined, undefined, "default"),
    );
  });

  it("returns null when nothing at all is configured", () => {
    expect(resolveEffectiveConfigValue(undefined, null, null)).toBeNull();
    expect(resolveEffectiveConfigValue(null, null, null)).toBeNull();
  });

  it("works for numbers exactly like it works for strings", () => {
    expect(resolveEffectiveConfigValue(undefined, undefined, 100)).toBe(100);
    expect(resolveEffectiveConfigValue(undefined, 50, 100)).toBe(50);
    expect(resolveEffectiveConfigValue(25, 50, 100)).toBe(25);
  });
});

describe("CONFIG_FIELDS", () => {
  it("declares exactly the ten editable configuration fields, mode first", () => {
    // `pricingMode` leads deliberately: it decides which of the others matter at
    // all, and reading the rule names before knowing whether rules are in use is
    // reading the settings in the wrong order.
    expect(CONFIG_FIELDS.map((field) => field.key)).toEqual([
      "pricingMode",
      "automationRuleStandard",
      "automationRulePromoted",
      "srpMetadataKey",
      "srpPriceListId",
      "changeCap",
      "minMarginPercent",
      "marketplaceId",
      "salesChannelId",
      "salesChannelName",
    ]);
  });

  it("keeps each key, column and env var distinct", () => {
    const keys = CONFIG_FIELDS.map((field) => field.key);
    const columns = CONFIG_FIELDS.map((field) => field.column);
    const envVars = CONFIG_FIELDS.map((field) => field.envVar).filter((envVar) => envVar !== null);

    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(columns).size).toBe(columns.length);
    expect(new Set(envVars).size).toBe(envVars.length);
  });

  it("names each env var ALLEGRO_<FIELD>, matching the column it locks", () => {
    for (const field of CONFIG_FIELDS.filter((entry) => entry.envVar !== null)) {
      expect(field.envVar).toMatch(/^ALLEGRO_[A-Z_]+$/);
    }
  });

  it("keeps the minimum margin a pure store setting, with no env lock", () => {
    // Company pricing policy: changed in the admin, never pinned by the deployment.
    const unlocked = CONFIG_FIELDS.filter((field) => field.envVar === null).map(
      (field) => field.key,
    );
    expect(unlocked).toEqual(["minMarginPercent"]);
  });

  it("flags marketplaceId and salesChannelId as wiring-critical, and nothing else", () => {
    // A wrong value here silently breaks the Allegro<->Medusa mapping rather than
    // merely mis-tuning a run, so the admin renders an explicit re-scoping warning
    // only for these two.
    const critical = CONFIG_FIELDS.filter((field) => field.wiringCritical).map(
      (field) => field.key,
    );
    expect(critical.toSorted()).toEqual(["marketplaceId", "salesChannelId"]);
  });

  it("gives change_cap and min_margin_percent a number input, pricing_mode a picker, and every other field a text input", () => {
    const numberFields = CONFIG_FIELDS.filter((field) => field.kind === "number").map(
      (field) => field.key,
    );
    expect(numberFields).toEqual(["changeCap", "minMarginPercent"]);

    const choiceFields = CONFIG_FIELDS.filter((field) => field.kind === "choice").map(
      (field) => field.key,
    );
    expect(choiceFields).toEqual(["pricingMode"]);
  });

  it("gives every choice field a non-empty option set, and no empty-string value", () => {
    // An empty `value` is not a cosmetic problem: the admin renders these through
    // a Select, and a `<Select.Item value="">` crashes the whole page on mount.
    // "Nothing chosen" is expressed by the persisted column being null, never by
    // an option.
    for (const field of CONFIG_FIELDS.filter((entry) => entry.kind === "choice")) {
      expect(field.choices?.length).toBeGreaterThan(0);
      for (const choice of field.choices ?? []) {
        expect(choice.value).not.toBe("");
        expect(choice.label.length).toBeGreaterThan(0);
        expect(choice.description.length).toBeGreaterThan(0);
      }
    }
  });

  it("gives no other field a choice list", () => {
    const withChoices = CONFIG_FIELDS.filter((field) => field.choices !== undefined).map(
      (field) => field.key,
    );
    expect(withChoices).toEqual(["pricingMode"]);
  });
});

describe("numberFieldError", () => {
  const field = (key: string) => CONFIG_FIELDS.find((entry) => entry.key === key)!;

  it("keeps change_cap a positive integer", () => {
    expect(numberFieldError(field("changeCap"), 5)).toBeNull();
    expect(numberFieldError(field("changeCap"), 0)).not.toBeNull();
    expect(numberFieldError(field("changeCap"), 1.5)).not.toBeNull();
  });

  it("takes min_margin_percent as 0 <= x < 100 with at most two decimals", () => {
    for (const ok of [0, 1, 1.5, 12.25, 99.99]) {
      expect(numberFieldError(field("minMarginPercent"), ok)).toBeNull();
    }
    for (const bad of [-0.01, 100, 250, 1.234, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(numberFieldError(field("minMarginPercent"), bad)).not.toBeNull();
    }
  });
});
