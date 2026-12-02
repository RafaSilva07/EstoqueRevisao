import { MigrationInterface, QueryRunner } from 'typeorm';

export class SystemLogsCriticalIndex1791763200000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE INDEX "IDX_system_logs_critical_level_timestamp"
      ON "system_logs" ("level", "timestamp" DESC)
      WHERE "level" IN ('ERROR', 'FATAL')
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP INDEX "IDX_system_logs_critical_level_timestamp"');
  }
}
