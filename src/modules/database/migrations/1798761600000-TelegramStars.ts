import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TelegramStars1798761600000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE invoices ADD COLUMN telegram_charge_id text');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE invoices DROP COLUMN telegram_charge_id');
  }
}
