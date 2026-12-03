// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { api, ApiError } from './api';
import { LogsMonitoringPage } from './LogsMonitoringPage';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('pagina pelos filtros aplicados e limpa a consulta voltando à primeira página', async () => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const requests: URLSearchParams[] = [];
  let rejectNextList = false;
  vi.spyOn(api, 'get').mockImplementation((path) => {
    if (path === '/logs/metrics') return Promise.resolve(null);
    const { searchParams } = new URL(path, 'http://localhost');
    requests.push(searchParams);
    if (rejectNextList) {
      rejectNextList = false;
      return Promise.reject(new ApiError('O monitoramento está ocupado.', 'LOGS_READ_QUEUE_FULL', undefined, 503, 2));
    }
    return Promise.resolve({ items: [], meta: { page: Number(searchParams.get('page')), limit: 15, total: 45, totalPages: 3 } });
  });

  const click = (label: string) => act(async () => {
    Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.trim().endsWith(label))!.click();
    await Promise.resolve();
  });

  try {
    await act(async () => {
      root.render(<LogsMonitoringPage />);
      await Promise.resolve();
    });
    const level = host.querySelector('select')!;
    expect(level.labels?.[0]?.textContent).toBe('Nível de Criticidade');
    const chooseLevel = (value: string) => act(async () => {
      level.value = value;
      level.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });

    await chooseLevel('ERROR');
    await click('Filtrar');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: '1', limit: '15', level: 'ERROR' });

    await click('Limpar');
    expect(level.value).toBe('');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: '1', limit: '15' });

    await chooseLevel('ERROR');
    await click('Filtrar');
    await chooseLevel('FATAL');
    await click('Próxima');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: '2', limit: '15', level: 'ERROR' });
    expect(host.textContent).toContain('Página 2 de 3');

    await click('Filtrar');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: '1', limit: '15', level: 'FATAL' });
    expect(host.textContent).toContain('Página 1 de 3');
    rejectNextList = true;
    await click('Próxima');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('O monitoramento está ocupado');
    expect(host.textContent).toContain('Aguarde até 2 segundos');
    expect(host.textContent).toContain('Os últimos dados carregados continuam visíveis.');
    expect(host.textContent).not.toContain('Nenhum log encontrado');
    expect(host.textContent).toContain('Página 1 de 3');
    const retry = host.querySelector<HTMLButtonElement>('[aria-label="Tentar novamente — lista de logs"]')!;
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    const requestCount = requests.length;
    retry.focus();
    await click('Tentar novamente');
    expect(requests).toHaveLength(requestCount);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(retry.getAttribute('aria-disabled')).toBe('false');
    expect(requests).toHaveLength(requestCount);
    expect(document.activeElement).toBe(retry);
    await click('Tentar novamente');
    expect(document.activeElement?.textContent).toContain('Registros de Logs Estruturados');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: '2', limit: '15', level: 'FATAL' });
    expect(host.textContent).toContain('Página 2 de 3');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('explica a cota na primeira carga sem exibir métricas ou lista vazia', async () => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const get = vi.spyOn(api, 'get').mockRejectedValue(
    new ApiError('Limite de consultas aos logs atingido.', 'LOGS_RATE_LIMITED', undefined, 429, 60),
  );

  try {
    await act(async () => {
      root.render(<LogsMonitoringPage />);
      await Promise.resolve();
    });
    expect(Array.from(host.querySelectorAll('[role="alert"]'), (alert) => alert.textContent)).toEqual([
      'Métricas. Você atingiu o limite de consultas aos logs.',
      'Lista de logs. Você atingiu o limite de consultas aos logs.',
    ]);
    expect(host.textContent).toContain('Aguarde até 60 segundos');
    expect(host.textContent).not.toContain('Total de Eventos');
    expect(host.textContent).not.toContain('Nenhum log encontrado');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(get).toHaveBeenCalledTimes(2);
    const retry = host.querySelector<HTMLButtonElement>('[aria-label="Tentar novamente — métricas"]')!;
    expect(retry.getAttribute('aria-disabled')).toBe('false');
    await act(async () => {
      retry.click();
      await Promise.resolve();
    });
    expect(get).toHaveBeenCalledTimes(3);
    expect(get).toHaveBeenLastCalledWith('/logs/metrics');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
