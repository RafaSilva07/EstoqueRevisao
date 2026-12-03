import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { arch, cpus, platform } from 'node:os';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ConfigService } from '@nestjs/config';
import { AdvancedConsoleLogger, DataSource } from 'typeorm';
import { runDeploymentMigrations } from '../../src/database/run-deployment-migrations';
import { databaseEntities, databaseMigrations } from '../../src/database/typeorm.config';
import { SystemLogQueryDto } from '../../src/modules/system-logs/dto/system-log-query.dto';
import { SystemLogEntity } from '../../src/modules/system-logs/entities/system-log.entity';
import { SystemLogsRepository } from '../../src/modules/system-logs/system-logs.repository';
import { SystemLogsService } from '../../src/modules/system-logs/system-logs.service';
import { paginate, PaginatedResult } from '../../src/shared/pagination/paginated-result.interface';

const rows = 500_000;
const warmup = 6;
const repetitions = 40;
const limit = 15;
const oldIndex = 'IDX_system_logs_level';
const newIndex = 'IDX_system_logs_critical_level_timestamp_id';
const migrationName = 'SystemLogsCriticalIndex1791763200000';
const cutoff = '2026-03-01T00:00:00.000Z';

const scenarios: Array<{ name: string; query: SystemLogQueryDto; total: number }> = [
  { name: 'error_first', query: { level: 'ERROR', page: 1, limit }, total: 4500 },
  {
    name: 'error_last_24h',
    query: { level: 'ERROR', startDate: '2026-02-28T00:00:00.000Z', endDate: cutoff, page: 1, limit },
    total: 81,
  },
  { name: 'error_second_page', query: { level: 'ERROR', page: 2, limit }, total: 4500 },
  { name: 'fatal_first', query: { level: 'FATAL', page: 1, limit }, total: 500 },
  { name: 'all_first', query: { page: 1, limit }, total: rows },
  { name: 'info_first', query: { level: 'INFO', page: 1, limit }, total: 470_000 },
  { name: 'empty', query: { eventId: 'sem-correspondencia', page: 1, limit }, total: 0 },
];

type Statement = { sql: string; parameters: unknown[] };
type QueryPlan = Record<string, unknown>;

interface SchemaState {
  levelIndexBytes: number;
  criticalIndexBytes: number | null;
  rowLevelSecurity: boolean;
}

interface ScenarioMeasurement {
  name: string;
  query: SystemLogQueryDto;
  response: PaginatedResult<SystemLogEntity>;
  samplesMs: number[];
  medianMs: number;
  p95Ms: number;
  plans: Array<Statement & { plan: QueryPlan }>;
}

class QueryRecorder extends AdvancedConsoleLogger {
  statements?: Statement[];

  override logQuery(sql: string, parameters: unknown[] = []): void {
    this.statements?.push({ sql, parameters });
  }

  override logMigration(message: string): void {
    console.error(message);
  }
}

async function seed(db: DataSource): Promise<void> {
  // Distribuição fixa e espalhada: 94% INFO, 5% WARN, 0,9% ERROR e 0,1% FATAL.
  await db.query(
    `INSERT INTO system_logs (id, "timestamp", level, error_code, event_id, description, context, details, environment)
     SELECT md5('log-' || n)::uuid,
            $2::timestamptz - (n * interval '10 seconds'),
            CASE WHEN bucket < 940 THEN 'INFO' WHEN bucket < 990 THEN 'WARN'
                 WHEN bucket < 999 THEN 'ERROR' ELSE 'FATAL' END,
            CASE WHEN bucket >= 940 THEN 'FICTICIO_' || (bucket % 8) END,
            'evento-ficticio-' || n,
            'Registro sintético ' || n,
            'ContextoFicticio' || (n % 16),
            jsonb_build_object('amostra', n, 'observacao', repeat(md5(n::text), 2)),
            'benchmark'
     FROM generate_series(1, $1::integer) AS g(n)
     CROSS JOIN LATERAL (SELECT (n * 37) % 1000 AS bucket) AS b`,
    [rows, cutoff],
  );
  await db.query('VACUUM (ANALYZE) system_logs');
}

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function inspectSchema(db: DataSource, expectCriticalIndex: boolean): Promise<SchemaState> {
  const [{ rls, levelBytes, criticalBytes }] = await db.query<{
    rls: boolean;
    levelBytes: string;
    criticalBytes: string | null;
  }[]>(
    `SELECT relrowsecurity AS rls,
            pg_relation_size(to_regclass($1)) AS "levelBytes",
            pg_relation_size(to_regclass($2)) AS "criticalBytes"
       FROM pg_class WHERE oid = 'system_logs'::regclass`,
    [`"${oldIndex}"`, `"${newIndex}"`],
  );
  assert(rls, 'A proteção de linhas da tabela deve seguir ativa.');
  assert(Number(levelBytes) > 0, 'O índice geral de nível deve permanecer disponível.');
  assert.equal(Boolean(criticalBytes), expectCriticalIndex);
  return {
    levelIndexBytes: Number(levelBytes),
    criticalIndexBytes: criticalBytes === null ? null : Number(criticalBytes),
    rowLevelSecurity: rls,
  };
}

async function measure(db: DataSource, recorder: QueryRecorder): Promise<ScenarioMeasurement[]> {
  const repository = new SystemLogsRepository(db);
  // A assinatura também aceita a implementação da develop, que sempre consulta sem cache.
  const findPage: (query: SystemLogQueryDto, useCache: boolean) => Promise<[SystemLogEntity[], number]> =
    repository.findAndCount.bind(repository);
  async function queryLogs(query: SystemLogQueryDto): Promise<PaginatedResult<SystemLogEntity>> {
    const [items, total] = await findPage(query, false);
    return paginate(items, total, query.page, query.limit);
  }
  const results = [];
  for (const { name, query, total } of scenarios) {
    recorder.statements = [];
    const response = await queryLogs(query);
    const statements = recorder.statements;
    recorder.statements = undefined;

    assert.equal(response.meta.total, total, name);
    assert.equal(response.meta.page, query.page, name);
    assert.equal(response.meta.limit, limit, name);
    assert.equal(response.meta.totalPages, Math.ceil(total / limit), name);
    assert.equal(response.items.length, total === 0 ? 0 : limit, name);
    assert(response.items.every((item, index, items) =>
      (!query.level || item.level === query.level)
      && (!query.startDate || item.timestamp >= new Date(query.startDate))
      && (!query.endDate || item.timestamp <= new Date(query.endDate))
      && (index === 0 || item.timestamp < items[index - 1].timestamp)), name);
    assert(statements.length >= (total === 0 ? 1 : 2), 'Consulta SQL incompleta.');

    for (let sample = 0; sample < warmup; sample += 1) await queryLogs(query);
    const samplesMs = [];
    for (let sample = 0; sample < repetitions; sample += 1) {
      const start = performance.now();
      await queryLogs(query);
      samplesMs.push(performance.now() - start);
    }

    const plans = [];
    for (const statement of statements) {
      const [result] = await db.query<Array<{ 'QUERY PLAN': QueryPlan[] }>>(
        `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${statement.sql}`,
        statement.parameters,
      );
      plans.push({ ...statement, plan: result['QUERY PLAN'][0] });
    }
    results.push({
      name, query, response, samplesMs,
      medianMs: percentile(samplesMs, 0.50),
      p95Ms: percentile(samplesMs, 0.95),
      plans,
    });
  }

  const first = results.find(({ name }) => name === 'error_first')!.response.items;
  const second = results.find(({ name }) => name === 'error_second_page')!.response.items;
  assert(first.at(-1)!.timestamp > second[0].timestamp, 'As duas páginas devem estar ordenadas e ser distintas.');
  return results;
}

async function measureRepeatedPage(db: DataSource, recorder: QueryRecorder): Promise<{
  coldStatements: number; repeatedStatements: number; repetitions: number; samplesMs: number[];
  medianMs: number; p95Ms: number;
}> {
  const service = new SystemLogsService(new SystemLogsRepository(db), new ConfigService());
  const query = scenarios[1].query;
  recorder.statements = [];
  const expected = await service.queryLogs(query);
  const coldStatements = recorder.statements.length;
  recorder.statements = [];
  const samplesMs = [];
  for (let sample = 0; sample < repetitions; sample += 1) {
    const started = performance.now();
    const response = await service.queryLogs(query);
    samplesMs.push(performance.now() - started);
    assert.deepEqual(response, expected);
  }
  const repeatedStatements = recorder.statements.length;
  recorder.statements = undefined;
  return { coldStatements, repeatedStatements, repetitions, samplesMs,
    medianMs: percentile(samplesMs, 0.50), p95Ms: percentile(samplesMs, 0.95) };
}

async function verifyConcurrentPrebuild(db: DataSource): Promise<{
  wrongDefinitionRejected: boolean; lockTimeoutVerified: boolean; concurrentIndexReused: boolean;
}> {
  const writer = db.createQueryRunner();
  try {
    await writer.startTransaction();
    await writer.query('LOCK TABLE "system_logs" IN ROW EXCLUSIVE MODE');
    await assert.rejects(runDeploymentMigrations(db), { code: '55P03' });
  } finally {
    if (writer.isTransactionActive) await writer.rollbackTransaction();
    await writer.release();
  }

  await db.query(`CREATE INDEX "${newIndex}" ON system_logs (level)`);
  await assert.rejects(runDeploymentMigrations(db), /definição divergente/);
  await db.query(`DROP INDEX "${newIndex}"`);

  const sqlFile = resolve(__dirname, '../../../../documentos/scripts/criar_indice_logs_criticos.sql');
  const session = db.createQueryRunner();
  try {
    for (const statement of readFileSync(sqlFile, 'utf8').split(';')) {
      if (statement.trim()) await session.query(statement);
    }
  } finally {
    await session.release();
  }
  const readIndex = (): Promise<Array<{ oid: string }>> =>
    db.query('SELECT to_regclass(quote_ident($1))::oid::text AS oid', [newIndex]);
  const before = await readIndex();
  assert(before[0].oid);
  assert.deepEqual(await runDeploymentMigrations(db), [migrationName]);
  assert.deepEqual(await readIndex(), before);
  return { wrongDefinitionRejected: true, lockTimeoutVerified: true, concurrentIndexReused: true };
}

async function verifyTies(db: DataSource): Promise<{
  existingLogs: number; returnedLogs: number; uniqueIds: number; matchesExpectedOrder: boolean;
}> {
  const fixture = await db.query<Array<{ id: string }>>(
    `INSERT INTO system_logs (id, "timestamp", level, event_id, description, context)
     SELECT md5('empate' || n)::uuid, '2026-03-01T00:00:00Z', 'ERROR',
            'empate-' || n, 'Registro sintético', 'EmpateFicticio'
     FROM generate_series(1, 36) AS g(n)
     RETURNING id`,
  );
  const service = new SystemLogsService(new SystemLogsRepository(db), new ConfigService());
  const ids: string[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const result = await service.queryLogs({ page, limit, level: 'ERROR', context: 'EmpateFicticio' });
    assert.equal(result.meta.total, fixture.length);
    ids.push(...result.items.map(({ id }) => id));
  }
  const expected = fixture.map(({ id }) => id).sort().reverse();
  return {
    existingLogs: fixture.length,
    returnedLogs: ids.length,
    uniqueIds: new Set(ids).size,
    matchesExpectedOrder: ids.every((id, position) => id === expected[position]),
  };
}

async function main(): Promise<void> {
  const host = process.env.BENCH_PG_HOST;
  assert(
    host?.startsWith('/') || host === '127.0.0.1',
    'Defina BENCH_PG_HOST para um socket Unix local ou 127.0.0.1.',
  );
  const port = Number(process.env.PGPORT ?? '5432');
  assert(Number.isInteger(port) && port >= 1 && port <= 65535, 'PGPORT inválida.');
  const baselineOnly = process.argv[2] === '--baseline-only';
  const migrationPosition = databaseMigrations.findIndex(({ name }) => name === migrationName);
  assert(baselineOnly || migrationPosition >= 0, 'A migração nova é necessária para o comparativo.');
  const initialMigrations = migrationPosition >= 0 ? databaseMigrations.slice(0, migrationPosition) : databaseMigrations;

  const database = `estoque_bench_${randomUUID().replace(/-/g, '')}`;
  const connection = { type: 'postgres' as const, host, port, ssl: false, connectTimeoutMS: 5000 };
  const admin = await new DataSource({ ...connection, database: 'postgres' }).initialize();
  const recorder = new QueryRecorder(['query']);
  const db = new DataSource({
    ...connection, database, logger: recorder, entities: databaseEntities,
    migrations: initialMigrations, migrationsTableName: 'schema_migrations',
  });
  let created = false;

  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await db.initialize();
    await runDeploymentMigrations(db);
    await seed(db);
    const [{ postgres, buffers, blockSize }] = await db.query<{
      postgres: string;
      buffers: string;
      blockSize: string;
    }[]>(
      "SELECT current_setting('server_version') AS postgres, current_setting('shared_buffers') AS buffers, current_setting('block_size') AS \"blockSize\"",
    );
    const environment = { postgres, buffers, blockSize, node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model };
    const before = { schema: await inspectSchema(db, false), results: await measure(db, recorder) };
    const report = { environment, rows, warmup, repetitions, cutoff, before };
    if (baselineOnly) {
      const repeatedPage = await measureRepeatedPage(db, recorder);
      const tiedTimestamps = await verifyTies(db);
      console.log(JSON.stringify({ ...report, repeatedPage, tiedTimestamps }, null, 2));
      return;
    }

    const migration = databaseMigrations[migrationPosition];
    db.migrations.push(new migration());
    const migrationStart = performance.now();
    assert.deepEqual(await runDeploymentMigrations(db), [migrationName]);
    const migrationMs = performance.now() - migrationStart;
    assert.deepEqual(await runDeploymentMigrations(db), []);

    const after = { schema: await inspectSchema(db, true), results: await measure(db, recorder) };
    const repeatedPage = await measureRepeatedPage(db, recorder);
    assert.equal(repeatedPage.repeatedStatements, 0, 'A página aquecida não deve consultar o banco.');
    const tiedTimestamps = await verifyTies(db);
    assert.equal(tiedTimestamps.uniqueIds, tiedTimestamps.existingLogs);
    assert(tiedTimestamps.matchesExpectedOrder, 'Empates devem aparecer em ordem de ID.');
    assert.deepEqual(after.results.map(({ response }) => response), before.results.map(({ response }) => response));
    await db.undoLastMigration();
    await inspectSchema(db, false);
    const deployment = await verifyConcurrentPrebuild(db);
    await inspectSchema(db, true);

    console.log(JSON.stringify({
      ...report, after, migrationMs, repeatedPage, deployment, tiedTimestamps, rollbackAndReapplyVerified: true,
    }, null, 2));
  } finally {
    try {
      if (db.isInitialized) await db.destroy();
      if (created) await admin.query(`DROP DATABASE "${database}"`);
    } finally {
      await admin.destroy();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
