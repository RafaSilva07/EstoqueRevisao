import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api, ApiError } from './api';
import {
  PaginatedLogs,
  SystemLog,
  SystemLogLevel,
  SystemLogMetrics,
} from './logs-monitoring.types';

const pageSize = 15;

function ReadingNotice({ message, subject, hasData, waitSeconds, loading, onRetry }: {
  message: string;
  subject: 'lista de logs' | 'métricas';
  hasData: boolean;
  waitSeconds?: number;
  loading: boolean;
  onRetry: (button: HTMLButtonElement) => void;
}) {
  const waitId = useId();
  const unavailable = loading || Boolean(waitSeconds);
  return (
    <div className="notice notice-error logs-reading-notice">
      <div>
        <p role="alert"><strong>{subject === 'métricas' ? 'Métricas' : 'Lista de logs'}.</strong> {message}</p>
        {hasData && <p>Os últimos dados carregados continuam visíveis.</p>}
        {waitSeconds && (
          <p id={waitId}>Aguarde até {waitSeconds} {waitSeconds === 1 ? 'segundo' : 'segundos'} para tentar novamente.</p>
        )}
      </div>
      <button
        type="button"
        className="secondary"
        aria-label={`Tentar novamente — ${subject}`}
        aria-describedby={waitSeconds ? waitId : undefined}
        aria-disabled={unavailable}
        onClick={(event) => { if (!unavailable) onRetry(event.currentTarget); }}
      >
        Tentar novamente
      </button>
    </div>
  );
}

export function LogsMonitoringPage() {
  const [logs, setLogs] = useState<PaginatedLogs | null>(null);
  const [metrics, setMetrics] = useState<SystemLogMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMetrics, setLoadingMetrics] = useState(true);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [simulationResult, setSimulationResult] = useState<string | null>(null);
  const [selectedLog, setSelectedLog] = useState<SystemLog | null>(null);
  const filterId = useId();
  const appliedFilters = useRef(new URLSearchParams());
  const latestLogsRequest = useRef(0);
  const latestMetricsRequest = useRef(0);
  const requestedPage = useRef(1);
  const metricsTitle = useRef<HTMLHeadingElement>(null);
  const logsTitle = useRef<HTMLHeadingElement>(null);
  const retryUntil = useRef(0);
  const [retryWait, setRetryWait] = useState<{ until: number; seconds: number }>();

  // Filtros
  const [search, setSearch] = useState('');
  const [level, setLevel] = useState<string>('');
  const [errorCode, setErrorCode] = useState('');
  const [context, setContext] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const page = logs?.meta.page ?? 1;

  useEffect(() => {
    if (!retryWait) return;
    const timer = window.setTimeout(() => setRetryWait(undefined), Math.max(0, retryWait.until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [retryWait]);

  const requestMessage = useCallback((error: unknown) => {
    if (!(error instanceof ApiError) || (error.status !== 429 && error.status !== 503)) {
      return 'Não foi possível carregar os dados.';
    }
    const seconds = error.retryAfterSeconds;
    if (seconds && seconds <= 2_147_483) {
      const until = Date.now() + seconds * 1000;
      if (until > retryUntil.current) {
        retryUntil.current = until;
        setRetryWait({ until, seconds });
      }
    }
    return error.status === 429
      ? 'Você atingiu o limite de consultas aos logs.'
      : 'O monitoramento está ocupado no momento.';
  }, []);

  const fetchMetrics = useCallback(async (retryButton?: HTMLButtonElement) => {
    if (Date.now() < retryUntil.current) return;
    const request = ++latestMetricsRequest.current;
    setLoadingMetrics(true);
    try {
      const data = await api.get<SystemLogMetrics>('/logs/metrics');
      if (request === latestMetricsRequest.current) {
        if (document.activeElement === retryButton) metricsTitle.current?.focus();
        setMetrics(data);
        setMetricsError(null);
      }
    } catch (err) {
      if (request === latestMetricsRequest.current) {
        setMetricsError(requestMessage(err));
      }
    } finally {
      if (request === latestMetricsRequest.current) setLoadingMetrics(false);
    }
  }, [requestMessage]);

  const fetchLogs = useCallback(async (currentPage: number, retryButton?: HTMLButtonElement) => {
    if (Date.now() < retryUntil.current) return;
    const request = ++latestLogsRequest.current;
    requestedPage.current = currentPage;
    const queryParams = new URLSearchParams(appliedFilters.current);
    queryParams.set('page', String(currentPage));
    queryParams.set('limit', String(pageSize));
    setLoading(true);
    try {
      const data = await api.get<PaginatedLogs>(`/logs?${queryParams.toString()}`);
      if (request === latestLogsRequest.current) {
        if (document.activeElement === retryButton) logsTitle.current?.focus();
        setLogs(data);
        setLogsError(null);
      }
    } catch (err) {
      if (request === latestLogsRequest.current) {
        setLogsError(requestMessage(err));
      }
    } finally {
      if (request === latestLogsRequest.current) setLoading(false);
    }
  }, [requestMessage]);

  useEffect(() => {
    void fetchMetrics();
    void fetchLogs(1);
  }, [fetchLogs, fetchMetrics]);

  const handleApplyFilters = (e: React.FormEvent) => {
    e.preventDefault();
    const filters = new URLSearchParams();
    if (search) filters.set('search', search);
    if (level) filters.set('level', level);
    if (errorCode) filters.set('errorCode', errorCode);
    if (context) filters.set('context', context);
    if (startDate) filters.set('startDate', new Date(startDate).toISOString());
    if (endDate) filters.set('endDate', new Date(endDate).toISOString());
    appliedFilters.current = filters;
    void fetchLogs(1);
  };

  const handleClearFilters = () => {
    setSearch('');
    setLevel('');
    setErrorCode('');
    setContext('');
    setStartDate('');
    setEndDate('');
    appliedFilters.current = new URLSearchParams();
    void fetchLogs(1);
  };

  const handleSimulate = async (type: 'conflict' | 'not-found' | 'database' | 'crash', repeat = 1) => {
    setSimulating(true);
    setSimulationResult(null);
    try {
      for (let i = 0; i < repeat; i++) {
        try {
          await api.post('/products/simulate-failure', { type });
        } catch (error: any) {
          if (i === repeat - 1) {
            setSimulationResult(`Resposta HTTP: ${error.status ?? 'Erro'} | Código: ${error.code ?? 'ERRO'} | Mensagem: ${error.message}`);
          }
        }
      }
      await fetchMetrics();
      await fetchLogs(1);
    } finally {
      setSimulating(false);
    }
  };

  const getLevelBadgeClass = (lvl: SystemLogLevel) => {
    switch (lvl) {
      case 'FATAL':
      case 'ERROR':
        return 'badge-error';
      case 'WARN':
        return 'badge-warn';
      case 'INFO':
      default:
        return 'badge-info';
    }
  };

  return (
    <div className="logs-monitoring-container" style={{ padding: '1.5rem', maxWidth: '1400px', margin: '0 auto' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
        <div>
          <h1 ref={metricsTitle} tabIndex={-1} style={{ margin: 0, fontSize: '1.75rem', fontWeight: 600 }}>Gerenciamento e Monitoramento de Logs</h1>
          <p className="page-description" style={{ margin: '0.25rem 0 0' }}>
            Observabilidade contínua de eventos, falhas esperadas/inesperadas, métricas e alertas em tempo real.
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            void fetchMetrics();
            void fetchLogs(requestedPage.current);
          }}
          disabled={loading || loadingMetrics || Boolean(retryWait)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', padding: '0.6rem 1rem' }}
        >
          <span aria-hidden="true">🔄</span>
          <span>Atualizar Dados</span>
        </button>
      </div>

      {metricsError && (
        <ReadingNotice
          message={metricsError}
          subject="métricas"
          hasData={Boolean(metrics)}
          waitSeconds={retryWait?.seconds}
          loading={loadingMetrics}
          onRetry={(button) => { void fetchMetrics(button); }}
        />
      )}
      {loadingMetrics && !metrics && <p role="status">Carregando métricas dos logs...</p>}

      {/* Condição de Alerta */}
      {metrics?.alert && (
        <div
          style={{
            padding: '1rem 1.25rem',
            borderRadius: '8px',
            marginBottom: '1.5rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            border: metrics.alert.triggered ? '2px solid #ef4444' : '1px solid #10b981',
            backgroundColor: metrics.alert.triggered ? '#fee2e2' : '#ecfdf5',
            color: metrics.alert.triggered ? '#991b1b' : '#065f46',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 700, fontSize: '1.1rem' }}>
              <span>{metrics.alert.triggered ? '🚨' : '✅'}</span>
              <span>
                {metrics.alert.triggered
                  ? 'CONDIÇÃO DE ALERTA DISPARADA (CRÍTICO)'
                  : metrics.alert.status === 'WARNING'
                  ? 'ATENÇÃO OPERACIONAL'
                  : 'SISTEMA OPERACIONAL ESTÁVEL'}
              </span>
            </div>
            <p style={{ margin: '0.35rem 0 0', fontSize: '0.95rem' }}>{metrics.alert.message}</p>
          </div>
          <div style={{ textAlign: 'right', fontSize: '0.85rem' }}>
            <div><strong>Regra:</strong> {metrics.alert.condition}</div>
            <div><strong>Janela:</strong> últimos {metrics.alert.windowMinutes} minutos ({metrics.alert.criticalErrorsInWindow} ocorrências)</div>
          </div>
        </div>
      )}

      {/* Cards de Métricas */}
      {metrics && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1rem', marginBottom: '1.5rem' }}>
        <div className="surface" style={{ padding: '1rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)' }}>
          <div style={{ fontSize: '0.85rem', color: '#6b7280' }}>Total de Eventos</div>
          <div style={{ fontSize: '1.8rem', fontWeight: 700, marginTop: '0.25rem' }}>{metrics.totalLogs}</div>
        </div>
        <div className="surface" style={{ padding: '1rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)', borderLeft: '4px solid #ef4444' }}>
          <div style={{ fontSize: '0.85rem', color: '#6b7280' }}>Erros Críticos (ERROR/FATAL)</div>
          <div style={{ fontSize: '1.8rem', fontWeight: 700, color: '#ef4444', marginTop: '0.25rem' }}>
            {metrics.countsByLevel.ERROR + metrics.countsByLevel.FATAL}
          </div>
        </div>
        <div className="surface" style={{ padding: '1rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)', borderLeft: '4px solid #f59e0b' }}>
          <div style={{ fontSize: '0.85rem', color: '#6b7280' }}>Falhas Esperadas (WARN)</div>
          <div style={{ fontSize: '1.8rem', fontWeight: 700, color: '#d97706', marginTop: '0.25rem' }}>
            {metrics.countsByLevel.WARN}
          </div>
        </div>
        <div className="surface" style={{ padding: '1rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)', borderLeft: '4px solid #3b82f6' }}>
          <div style={{ fontSize: '0.85rem', color: '#6b7280' }}>Eventos Informativos (INFO)</div>
          <div style={{ fontSize: '1.8rem', fontWeight: 700, color: '#2563eb', marginTop: '0.25rem' }}>
            {metrics.countsByLevel.INFO}
          </div>
        </div>
        <div className="surface" style={{ padding: '1rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)' }}>
          <div style={{ fontSize: '0.85rem', color: '#6b7280' }}>Taxa Geral de Falhas</div>
          <div style={{ fontSize: '1.8rem', fontWeight: 700, marginTop: '0.25rem' }}>
            {metrics.errorRatePercentage}%
          </div>
        </div>
      </div>}

      {/* Painel de Simulação de Falhas e Alertas */}
      <div className="surface" style={{ padding: '1.25rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)', marginBottom: '1.5rem' }}>
        <h2 style={{ fontSize: '1.15rem', fontWeight: 600, margin: '0 0 0.5rem' }}>
          🧪 Simulação de Falhas & Teste de Alerta (Requisito 1 & 4)
        </h2>
        <p style={{ margin: '0 0 1rem', fontSize: '0.9rem', color: '#6b7280' }}>
          Dispare testes controlados no endpoint existente de Produtos para verificar o tratamento de falhas padronizado e a gravação estruturada no log.
        </p>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
          <button
            type="button"
            className="secondary"
            onClick={() => handleSimulate('conflict')}
            disabled={simulating}
            style={{ borderColor: '#f59e0b', color: '#b45309' }}
          >
            ⚠️ Falha Esperada: Conflito (409)
          </button>

          <button
            type="button"
            className="secondary"
            onClick={() => handleSimulate('not-found')}
            disabled={simulating}
            style={{ borderColor: '#f59e0b', color: '#b45309' }}
          >
            🔍 Falha Esperada: Não Encontrado (404)
          </button>

          <button
            type="button"
            className="secondary"
            onClick={() => handleSimulate('database')}
            disabled={simulating}
            style={{ borderColor: '#ef4444', color: '#b91c1c' }}
          >
            🛑 Falha Inesperada: Banco Indisponível (503)
          </button>

          <button
            type="button"
            className="secondary"
            onClick={() => handleSimulate('crash')}
            disabled={simulating}
            style={{ borderColor: '#ef4444', color: '#b91c1c' }}
          >
            💥 Falha Inesperada: Erro Interno (500)
          </button>

          <button
            type="button"
            className="primary"
            onClick={() => handleSimulate('database', 11)}
            disabled={simulating}
            style={{ backgroundColor: '#dc2626', borderColor: '#b91c1c' }}
          >
            🚨 Disparar Rajada (11 Erros) para Ativar Alerta
          </button>
        </div>

        {simulationResult && (
          <div style={{ marginTop: '0.85rem', padding: '0.65rem 0.85rem', backgroundColor: '#f3f4f6', borderRadius: '6px', fontSize: '0.85rem', fontFamily: 'monospace' }}>
            {simulationResult}
          </div>
        )}
      </div>

      {/* Erros Recorrentes */}
      {metrics && metrics.topRecurringErrors.length > 0 && (
        <div className="surface" style={{ padding: '1.25rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)', marginBottom: '1.5rem' }}>
          <h2 style={{ fontSize: '1.15rem', fontWeight: 600, margin: '0 0 0.75rem' }}>
            📊 Erros Recorrentes Identificados (Requisito 4)
          </h2>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #e5e7eb', textAlign: 'left' }}>
                  <th style={{ padding: '0.5rem' }}>Código do Erro</th>
                  <th style={{ padding: '0.5rem' }}>Severidade</th>
                  <th style={{ padding: '0.5rem' }}>Ocorrências</th>
                  <th style={{ padding: '0.5rem' }}>% do Total de Erros</th>
                  <th style={{ padding: '0.5rem' }}>Última Ocorrência</th>
                  <th style={{ padding: '0.5rem' }}>Exemplo da Mensagem</th>
                </tr>
              </thead>
              <tbody>
                {metrics.topRecurringErrors.map((err) => (
                  <tr key={err.errorCode} style={{ borderBottom: '1px solid #f3f4f6' }}>
                    <td style={{ padding: '0.5rem', fontWeight: 600, fontFamily: 'monospace' }}>{err.errorCode}</td>
                    <td style={{ padding: '0.5rem' }}>
                      <span style={{
                        padding: '2px 8px', borderRadius: '12px', fontSize: '0.75rem', fontWeight: 700,
                        backgroundColor: err.severity === 'WARN' ? '#fef3c7' : '#fee2e2',
                        color: err.severity === 'WARN' ? '#92400e' : '#991b1b',
                      }}>
                        {err.severity}
                      </span>
                    </td>
                    <td style={{ padding: '0.5rem', fontWeight: 700 }}>{err.count}</td>
                    <td style={{ padding: '0.5rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <div style={{ width: '60px', height: '8px', backgroundColor: '#e5e7eb', borderRadius: '4px', overflow: 'hidden' }}>
                          <div style={{ width: `${Math.min(err.percentage, 100)}%`, height: '100%', backgroundColor: err.severity === 'WARN' ? '#f59e0b' : '#ef4444' }} />
                        </div>
                        <span>{err.percentage}%</span>
                      </div>
                    </td>
                    <td style={{ padding: '0.5rem', fontSize: '0.85rem' }}>{new Date(err.lastOccurrence).toLocaleTimeString()}</td>
                    <td style={{ padding: '0.5rem', fontSize: '0.85rem', color: '#4b5563', maxWidth: '300px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {err.sampleDescription}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Formulário de Busca e Filtros */}
      <div className="surface" style={{ padding: '1.25rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)', marginBottom: '1.5rem' }}>
        <h2 style={{ fontSize: '1.15rem', fontWeight: 600, margin: '0 0 1rem' }}>
          🔍 Busca e Filtragem de Logs (Requisito 3)
        </h2>
        <form onSubmit={handleApplyFilters} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1rem', alignItems: 'flex-end' }}>
          <div>
            <label htmlFor={`${filterId}-search`} style={{ display: 'block', fontSize: '0.85rem', marginBottom: '0.35rem' }}>Palavra-chave / Descrição</label>
            <input
              id={`${filterId}-search`}
              type="text"
              placeholder="Ex: banco, produto, duplicado..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #d1d5db' }}
            />
          </div>

          <div>
            <label htmlFor={`${filterId}-level`} style={{ display: 'block', fontSize: '0.85rem', marginBottom: '0.35rem' }}>Nível de Criticidade</label>
            <select
              id={`${filterId}-level`}
              value={level}
              onChange={(e) => setLevel(e.target.value)}
              style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #d1d5db' }}
            >
              <option value="">Todos os Níveis</option>
              <option value="INFO">INFO</option>
              <option value="WARN">WARN (Falhas Esperadas)</option>
              <option value="ERROR">ERROR (Falhas Inesperadas)</option>
              <option value="FATAL">FATAL (Crítico / Banco)</option>
            </select>
          </div>

          <div>
            <label htmlFor={`${filterId}-error-code`} style={{ display: 'block', fontSize: '0.85rem', marginBottom: '0.35rem' }}>Código do Erro</label>
            <input
              id={`${filterId}-error-code`}
              type="text"
              placeholder="Ex: PRODUCT_NOT_FOUND"
              value={errorCode}
              onChange={(e) => setErrorCode(e.target.value)}
              style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #d1d5db' }}
            />
          </div>

          <div>
            <label htmlFor={`${filterId}-context`} style={{ display: 'block', fontSize: '0.85rem', marginBottom: '0.35rem' }}>Classe / Origem</label>
            <input
              id={`${filterId}-context`}
              type="text"
              placeholder="Ex: ProductsController"
              value={context}
              onChange={(e) => setContext(e.target.value)}
              style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #d1d5db' }}
            />
          </div>

          <div>
            <label htmlFor={`${filterId}-start`} style={{ display: 'block', fontSize: '0.85rem', marginBottom: '0.35rem' }}>Data/Hora Início</label>
            <input
              id={`${filterId}-start`}
              type="datetime-local"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #d1d5db' }}
            />
          </div>

          <div>
            <label htmlFor={`${filterId}-end`} style={{ display: 'block', fontSize: '0.85rem', marginBottom: '0.35rem' }}>Data/Hora Fim</label>
            <input
              id={`${filterId}-end`}
              type="datetime-local"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #d1d5db' }}
            />
          </div>

          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button type="submit" className="primary" style={{ flex: 1, padding: '0.55rem' }} disabled={loading || Boolean(retryWait)}>
              Filtrar
            </button>
            <button type="button" className="secondary" onClick={handleClearFilters} style={{ padding: '0.55rem' }} disabled={loading || Boolean(retryWait)}>
              Limpar
            </button>
          </div>
        </form>
      </div>

      {/* Tabela de Logs */}
      <div className="surface" style={{ padding: '1.25rem', borderRadius: '8px', border: '1px solid var(--border-color, #e5e7eb)' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
          <h2 ref={logsTitle} tabIndex={-1} style={{ fontSize: '1.15rem', fontWeight: 600, margin: 0 }}>
            Registros de Logs Estruturados{logs ? ` (${logs.meta.total})` : ''}
          </h2>
          {logs && <div style={{ fontSize: '0.85rem', color: 'var(--muted)' }}>Página {page} de {logs.meta.totalPages || 1}</div>}
        </div>

        {logsError && (
          <ReadingNotice
            message={logsError}
            subject="lista de logs"
            hasData={Boolean(logs)}
            waitSeconds={retryWait?.seconds}
            loading={loading}
            onRetry={(button) => { void fetchLogs(requestedPage.current, button); }}
          />
        )}
        {loading && (
          <div role="status" style={{ padding: '2rem', textAlign: 'center', color: 'var(--muted)' }}>Carregando registros de logs...</div>
        )}
        {!loading && !logsError && logs?.items.length === 0 && (
          <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--muted)' }}>Nenhum log encontrado para os filtros selecionados.</div>
        )}
        {logs && logs.items.length > 0 && (
          <div role="region" aria-label="Tabela de logs" tabIndex={0} style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #e5e7eb', textAlign: 'left', backgroundColor: '#f9fafb' }}>
                  <th style={{ padding: '0.6rem 0.5rem' }}>Data / Hora</th>
                  <th style={{ padding: '0.6rem 0.5rem' }}>Nível</th>
                  <th style={{ padding: '0.6rem 0.5rem' }}>Código do Erro</th>
                  <th style={{ padding: '0.6rem 0.5rem' }}>Event ID</th>
                  <th style={{ padding: '0.6rem 0.5rem' }}>Classe de Origem</th>
                  <th style={{ padding: '0.6rem 0.5rem' }}>Descrição do Evento</th>
                  <th style={{ padding: '0.6rem 0.5rem', textAlign: 'center' }}>Ações</th>
                </tr>
              </thead>
              <tbody>
                {logs.items.map((log) => (
                  <tr key={log.id} style={{ borderBottom: '1px solid #f3f4f6' }}>
                    <td style={{ padding: '0.5rem', whiteSpace: 'nowrap', color: '#4b5563' }}>
                      {new Date(log.timestamp).toLocaleString('pt-BR')}
                    </td>
                    <td style={{ padding: '0.5rem' }}>
                      <span style={{
                        padding: '2px 8px', borderRadius: '12px', fontSize: '0.75rem', fontWeight: 700, whiteSpace: 'nowrap',
                        backgroundColor:
                          log.level === 'FATAL' || log.level === 'ERROR' ? '#fee2e2' :
                          log.level === 'WARN' ? '#fef3c7' : '#dbeafe',
                        color:
                          log.level === 'FATAL' || log.level === 'ERROR' ? '#991b1b' :
                          log.level === 'WARN' ? '#92400e' : '#1e40af',
                      }}>
                        {log.level}
                      </span>
                    </td>
                    <td style={{ padding: '0.5rem', fontFamily: 'monospace', fontWeight: 600 }}>
                      {log.errorCode || '-'}
                    </td>
                    <td style={{ padding: '0.5rem', fontFamily: 'monospace', fontSize: '0.8rem', color: '#6b7280' }} title={log.eventId}>
                      {log.eventId.length > 12 ? `${log.eventId.substring(0, 12)}…` : log.eventId}
                    </td>
                    <td style={{ padding: '0.5rem', color: '#374151' }}>
                      {log.context}
                    </td>
                    <td style={{ padding: '0.5rem', maxWidth: '350px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={log.description}>
                      {log.description}
                    </td>
                    <td style={{ padding: '0.5rem', textAlign: 'center' }}>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => setSelectedLog(log)}
                        style={{ padding: '0.25rem 0.6rem', fontSize: '0.8rem' }}
                      >
                        Ver Detalhes
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Paginação */}
        {logs && logs.meta.totalPages > 1 && (
          <div style={{ display: 'flex', justifyContent: 'center', gap: '0.5rem', marginTop: '1.25rem' }}>
            <button
              type="button"
              className="secondary"
              onClick={() => { void fetchLogs(page - 1); }}
              disabled={page <= 1 || loading || Boolean(logsError) || Boolean(retryWait)}
            >
              Anterior
            </button>
            <span style={{ display: 'flex', alignItems: 'center', padding: '0 0.5rem', fontSize: '0.9rem' }}>
              Página {page} de {logs.meta.totalPages}
            </span>
            <button
              type="button"
              className="secondary"
              onClick={() => { void fetchLogs(page + 1); }}
              disabled={page >= logs.meta.totalPages || loading || Boolean(logsError) || Boolean(retryWait)}
            >
              Próxima
            </button>
          </div>
        )}
      </div>

      {/* Modal de Detalhes do Log */}
      {selectedLog && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
        }}>
          <div className="surface" style={{
            width: '90%', maxWidth: '750px', maxHeight: '90vh', overflowY: 'auto',
            padding: '1.5rem', borderRadius: '8px', boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1)',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 600 }}>Detalhes da Ocorrência de Log</h3>
              <button type="button" className="secondary" onClick={() => setSelectedLog(null)} style={{ padding: '0.25rem 0.5rem' }}>
                ✕
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '1rem', fontSize: '0.9rem' }}>
              <div><strong>Identificador (ID):</strong> <span style={{ fontFamily: 'monospace' }}>{selectedLog.id}</span></div>
              <div><strong>Event ID / Request ID:</strong> <span style={{ fontFamily: 'monospace' }}>{selectedLog.eventId}</span></div>
              <div><strong>Data / Hora:</strong> {new Date(selectedLog.timestamp).toISOString()}</div>
              <div><strong>Nível:</strong> {selectedLog.level}</div>
              <div><strong>Código do Erro:</strong> <span style={{ fontFamily: 'monospace' }}>{selectedLog.errorCode || 'N/A'}</span></div>
              <div><strong>Classe / Origem:</strong> {selectedLog.context}</div>
              <div><strong>Ambiente:</strong> {selectedLog.environment}</div>
            </div>

            <div style={{ marginBottom: '1rem' }}>
              <strong>Descrição:</strong>
              <div style={{ marginTop: '0.25rem', padding: '0.5rem', backgroundColor: '#f9fafb', borderRadius: '4px', border: '1px solid #e5e7eb' }}>
                {selectedLog.description}
              </div>
            </div>

            <div>
              <strong>Metadados & Detalhes Estruturados (JSON Sanitizado):</strong>
              <pre style={{
                marginTop: '0.5rem', padding: '1rem', backgroundColor: '#1e293b', color: '#f8fafc',
                borderRadius: '6px', fontSize: '0.85rem', overflowX: 'auto', maxHeight: '250px',
              }}>
                {JSON.stringify(selectedLog.details, null, 2) || '{}'}
              </pre>
            </div>

            <div style={{ textAlign: 'right', marginTop: '1.25rem' }}>
              <button type="button" className="primary" onClick={() => setSelectedLog(null)}>
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

