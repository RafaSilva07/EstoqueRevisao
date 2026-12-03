// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { api, ApiError } from './api';
import { LogsMonitoringPage } from './LogsMonitoringPage';

afterEach(() => vi.restoreAllMocks());

it('pagina pelos filtros aplicados e limpa a consulta voltando à primeira página', async () => {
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
      return Promise.reject(new ApiError('O monitoramento está ocupado.', 'LOGS_READ_QUEUE_FULL', undefined, 503));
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
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('O monitoramento está ocupado.');
    expect(host.textContent).toContain('Página 1 de 3');
    await click('Atualizar Dados');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: '2', limit: '15', level: 'FATAL' });
    expect(host.textContent).toContain('Página 2 de 3');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
