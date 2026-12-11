/**
 * Response shapes the admin pages read.
 *
 * Hand-written rather than imported from the server: the admin bundle is compiled
 * with its own tsconfig and must not pull in server code (Medusa's model
 * definitions, the module service, `node:crypto`). These mirror the routes under
 * `src/api/admin/allegro`, and the routes' own tests are what keep them honest.
 */

export type SyncProvider = "offers" | "price-automation" | "prices" | "stock" | "orders" | "fees";

export type SyncStatus = "idle" | "running" | "ok" | "error";

export interface Connection {
  connected: boolean;
  environment: string;
  accountLogin?: string;
  scope?: string;
  expiresAt?: string;
  connectedAt?: string;
  expired?: boolean;
  refreshTokenMissing?: boolean;
  credentialsUnreadable?: boolean;
  priceSyncDisabled: boolean;
  scopesRequested: string;
}

export interface SyncStateRow {
  id: string;
  provider: SyncProvider | string;
  status: SyncStatus;
  last_synced_at?: string | null;
  last_error?: string | null;
  cursor?: string | null;
  counts?: Record<string, unknown> | null;
  write_scope_missing?: boolean;
}

export type RuntimeToggleKey =
  | "priceSync"
  | "stockSync"
  | "ordersSync"
  | "fulfillmentWriteback"
  | "invoiceAttach";

/**
 * One runtime writer as the settings page renders it.
 *
 * The switch binds to `persistedEnabled`; when `forceDisabled` is set the environment is
 * holding the writer off whatever is persisted, so the UI locks the switch shows a lock
 * with a plain-language reason instead of an armed writer that never runs. `envVar` is
 * shown ONLY in that locked state, where it is the remedy - never as a caption under a
 * switch that is working normally.
 */
export interface RuntimeToggle {
  key: RuntimeToggleKey;
  column: string;
  label: string;
  description: string;
  envVar: string;
  persistedEnabled: boolean;
  forceDisabled: boolean;
  effectiveEnabled: boolean;
}

export interface PublicOptions {
  environment: string;
  pricingMode: string;
  automationRules?: { promoted: string; standard: string };
  changeCap: number;
  salesChannelId?: string;
  salesChannelName?: string;
  stockLocationIds: string[];
  srpMetadataKey?: string;
  srpPriceListId?: string;
  marketplaceId: string;
  scopes: string;
}

export type ConfigFieldKey =
  | "pricingMode"
  | "automationRuleStandard"
  | "automationRulePromoted"
  | "srpMetadataKey"
  | "srpPriceListId"
  | "changeCap"
  | "minMarginPercent"
  | "marketplaceId"
  | "salesChannelId"
  | "salesChannelName";

/**
 * One editable sync-configuration field as the settings page renders it.
 *
 * Sibling of `RuntimeToggle`: the input binds to `persistedValue`; when `locked` is
 * set the environment is pinning `effectiveValue` whatever is persisted, so the UI
 * disables the input and says so, instead of showing an edit that never takes
 * effect. `wiringCritical` marks the two fields (`marketplaceId`, `salesChannelId`)
 * where a wrong value re-scopes which Medusa products this plugin matches against
 * Allegro, rather than merely mis-tuning a run - the page renders an explicit
 * warning next to those two.
 */
/** One option of a `choice` field, with the sentence the picker shows for it. */
export interface ConfigFieldChoice {
  value: string;
  label: string;
  description: string;
}

export interface ConfigField {
  key: ConfigFieldKey;
  column: string;
  label: string;
  description: string;
  /** `null` for a pure store setting, which nothing outside the admin can lock. */
  envVar: string | null;
  kind: "text" | "number" | "choice";
  /**
   * A decimal number field's accepted range. Absent on a number field means a
   * positive integer (the change cap).
   */
  numberRange?: { min: number; maxExclusive: number; decimals: number };
  /** Present only on a `choice` field. Never contains an empty `value`. */
  choices?: ConfigFieldChoice[];
  wiringCritical: boolean;
  persistedValue: string | number | null;
  envOverride: string | number | null;
  configDefault: string | number | null;
  effectiveValue: string | number | null;
  locked: boolean;
}

export interface OverviewResponse {
  connection: Connection;
  sync_state: SyncStateRow[];
  toggles: RuntimeToggle[];
  configFields: ConfigField[];
  options: PublicOptions;
}

/** The settings CRUD route's response, and the shape a toggle or field write returns. */
export interface SettingsResponse {
  toggles: RuntimeToggle[];
  configFields: ConfigField[];
}

export type OfferConflict = "missing-external-id" | "duplicate-sku" | "no-variant" | "no-offer";

export interface OfferRow {
  id: string;
  sku: string;
  offer_id?: string | null;
  variant_id?: string | null;
  name?: string | null;
  status?: string | null;
  category_id?: string | null;
  ean?: string | null;
  price_amount?: string | null;
  price_currency?: string | null;
  available_quantity?: number | null;
  /** Three-state: true / false / null meaning the promo sweep has not resolved it. */
  promoted?: boolean | null;
  price_sync_enabled?: boolean;
  price_mode?: string | null;
  automation_rule?: string | null;
  automation_rule_id?: string | null;
  automation_synced_at?: string | null;
  price_automation_drift?: boolean;
  price_synced_at?: string | null;
  stock_synced_at?: string | null;
  conflict?: OfferConflict | null;
  conflict_detail?: string | null;
  last_error?: string | null;
  /** Present only when the row was fetched with `?economics=1`. */
  economics?: OfferEconomicsDTO | null;
}

/**
 * What one offer earns at its live price, as `?economics=1` returns it.
 *
 * Every field is independently optional and an absent one always means
 * "unknown", never "zero" - see `workflows/lib/offer-economics.ts` for why a
 * defaulted commission or cost would overstate what an offer makes.
 */
export interface OfferEconomicsDTO {
  selling_price?: number;
  currency?: string | null;
  net_cost?: number;
  cost_gross?: number;
  commission_rate?: number;
  commission_amount?: number;
  margin_amount?: number;
  margin_pct?: number;
}

export interface OffersResponse {
  offers: OfferRow[];
  count: number;
  limit: number;
  offset: number;
}

export interface PricePushRow {
  id: string;
  sku: string;
  offer_id?: string | null;
  result: "observed" | "success" | "failed" | "skipped";
  bound_floor?: string | null;
  bound_ceiling?: string | null;
  price_mode_old?: string | null;
  price_mode_new?: string | null;
  rule_name_old?: string | null;
  rule_name_new?: string | null;
  promotion_state?: string | null;
  pushed_at?: string | null;
  pushed_by?: string | null;
  allegro_command_id?: string | null;
  error?: string | null;
}

export interface OfferDetailResponse {
  offer: OfferRow;
  pushes: PricePushRow[];
}

export interface CategoryRateRow {
  id: string;
  category_id: string;
  name?: string | null;
  commission_rate?: number | string | null;
  promoted_commission_rate?: number | string | null;
}

export interface CategoryRatesResponse {
  category_rates: CategoryRateRow[];
}

/** Roll-up of the offer table for the product-list status widget. */
export interface AllegroSummary {
  total: number;
  linked: number;
  unlinked: number;
  drifting: number;
  conflicts: number;
}

export interface SummaryResponse {
  summary: AllegroSummary;
}

export interface AllegroOrderRow {
  id: string;
  checkout_form_id: string;
  medusa_order_id?: string | null;
  allegro_status?: string | null;
  fulfillment_status?: string | null;
  derived_status?: string | null;
  buyer_login?: string | null;
  total_to_pay?: string | null;
  currency?: string | null;
  last_event_at?: string | null;
  synced_at?: string | null;
  last_error?: string | null;
  line_conflicts?:
    | { sku: string | null; offerId: string | null; name: string; quantity: number }[]
    | null;
  /** `total-mismatch` when the Medusa total disagrees with what Allegro says was paid. */
  conflict?: string | null;
  conflict_detail?: string | null;
}

export interface QuarantineEntry {
  key: string;
  error: string;
  since: string;
}

export interface OrdersResponse {
  orders: AllegroOrderRow[];
  /** Orders whose total disagrees with Allegro, across the whole table, not just this page. */
  totalMismatchCount?: number;
  count: number;
  limit: number;
  offset: number;
  quarantined: QuarantineEntry[];
  cursor: string | null;
  status: SyncStatus;
  last_error: string | null;
  last_synced_at: string | null;
}

export interface SinglePushResult {
  ok: boolean;
  status: "synced" | "noop" | "skipped" | "pending" | "error";
  message: string;
}

export interface RepairResult {
  ok: boolean;
  statusChanged?: boolean;
  created?: boolean;
  error?: string;
}

export interface ImportResult {
  skipped?: string;
  fetched: number;
  imported: number;
  created: number;
  failed: number;
  truncated: boolean;
  failedFormIds: string[];
  error?: string;
}

/** Every loop's summary carries these two, whatever else it carries. */
export interface SyncRunResponse {
  provider: string;
  result: { skipped?: string; error?: string } & Record<string, unknown>;
}
