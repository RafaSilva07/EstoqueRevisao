-- Execute com psql -X -v ON_ERROR_STOP=1, em uma sessão dedicada, fora de BEGIN/COMMIT.
SET lock_timeout = '3s';
SET statement_timeout = '15min';

CREATE INDEX CONCURRENTLY "IDX_system_logs_critical_level_timestamp_id"
ON "system_logs" ("level", "timestamp" DESC, "id" DESC)
WHERE "level" IN ('ERROR', 'FATAL');

SELECT i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
WHERE i.indexrelid = '"IDX_system_logs_critical_level_timestamp_id"'::regclass;

RESET lock_timeout;
RESET statement_timeout;
