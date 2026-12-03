import { MigrationInterface, QueryRunner } from 'typeorm';

const indexName = 'IDX_system_logs_critical_level_timestamp_id';
const indexDefinition = `(level, "timestamp" DESC, id DESC) WHERE ((level)::text = ANY ((ARRAY['ERROR'::character varying, 'FATAL'::character varying])::text[]))`;

export class SystemLogsCriticalIndex1791763200000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    // Em tabelas grandes, o índice pode ser criado CONCURRENTLY antes do deploy.
    const [existing] = await runner.query(`
      SELECT COALESCE(
        i.indisvalid AND i.indisready AND i.indrelid = 'system_logs'::regclass
        AND pg_get_indexdef(i.indexrelid) =
          format('CREATE INDEX %I ON %I.system_logs USING btree ', c.relname, n.nspname) || $2,
        FALSE
      ) AS valid
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.oid = to_regclass(quote_ident($1))
    `, [indexName, indexDefinition]) as Array<{ valid: boolean }>;
    if (existing) {
      if (!existing.valid) throw new Error(`Índice ${indexName} inválido ou com definição divergente.`);
      return;
    }

    const [timeouts] = await runner.query(`
      SELECT current_setting('lock_timeout') AS lock,
             current_setting('statement_timeout') AS statement
    `) as Array<{ lock: string; statement: string }>;
    await runner.query("SET LOCAL lock_timeout = '3s'");
    await runner.query("SET LOCAL statement_timeout = '30s'");
    await runner.query(`
      CREATE INDEX "${indexName}"
      ON "system_logs" ("level", "timestamp" DESC, "id" DESC)
      WHERE "level" IN ('ERROR', 'FATAL')
    `);
    await runner.query(
      "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
      [timeouts.lock, timeouts.statement],
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`DROP INDEX "${indexName}"`);
  }
}
