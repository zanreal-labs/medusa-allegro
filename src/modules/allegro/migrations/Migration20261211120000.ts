import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * Allegro's fee per order: the real one once Allegro has billed it, an estimate before.
 *
 * All nullable with no default: a row the fees loop has not reached yet reads as "no fee
 * known", never as a zero fee.
 */
export class Migration20261211120000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "allegro_order" add column if not exists "fee_breakdown" jsonb null, add column if not exists "fee_checked_at" timestamptz null, add column if not exists "fee_gross" text null, add column if not exists "fee_net" text null, add column if not exists "fee_source" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "allegro_order" drop column if exists "fee_breakdown", drop column if exists "fee_checked_at", drop column if exists "fee_gross", drop column if exists "fee_net", drop column if exists "fee_source";`);
  }

}
