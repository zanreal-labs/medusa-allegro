import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * The minimum-margin store setting.
 *
 * Nullable with no default: `null` reads as 0%, the break-even floor every store
 * already runs on, so applying this migration changes no price anywhere until an
 * operator sets a margin in the admin.
 */
export class Migration20261203120000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "allegro_settings" add column if not exists "min_margin_percent" real null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "allegro_settings" drop column if exists "min_margin_percent";`);
  }

}
