import type { Logger, MedusaContainer } from "@medusajs/framework/types";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { syncAllegroOrderFees } from "../workflows/sync-allegro-order-fees";

const JOB_NAME = "allegro-fees-sync";

/**
 * Allegro's fee per order, hourly.
 *
 * Hourly because nothing waits on it: Allegro bills the commission at the sale, and the
 * figure is read for bookkeeping, not to ship anything. A run reads at most
 * `FEES_BATCH` orders, one or two GETs each, and writes nothing to Allegro.
 */
export default async function allegroFeesSyncJob(container: MedusaContainer): Promise<void> {
  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER);
  const result = await syncAllegroOrderFees(container);
  if (result.skipped) {
    logger.info(`[${JOB_NAME}] skipped: ${result.skipped}`);
    return;
  }
  logger.info(
    `[${JOB_NAME}] due=${result.due} billed=${result.billed} estimated=${result.estimated} ` +
      `unchanged=${result.unchanged} noRate=${result.noRate} failed=${result.failed} ` +
      `billingReadable=${result.billingReadable}`,
  );
  if (result.error) {
    logger.warn(`[${JOB_NAME}] stopped early: ${result.error}`);
  }
}

/** Minute 17 of every hour: off the whole-hour boundary the other crons fire on. */
export const DEFAULT_FEES_SYNC_CRON = "17 * * * *";

/**
 * `ALLEGRO_FEES_SYNC_CRON` overrides the schedule. An env var rather than a plugin option
 * because Medusa evaluates `config.schedule` before the plugin's options exist; see the
 * offer-sync job.
 */
export const resolveFeesSyncSchedule = (env: NodeJS.ProcessEnv = process.env): string =>
  env.ALLEGRO_FEES_SYNC_CRON?.trim() || DEFAULT_FEES_SYNC_CRON;

export const config = {
  name: JOB_NAME,
  schedule: resolveFeesSyncSchedule(),
};
