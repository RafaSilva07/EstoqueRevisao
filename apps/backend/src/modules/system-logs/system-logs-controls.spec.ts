import { ExecutionContext } from '@nestjs/common';
import { from, lastValueFrom } from 'rxjs';
import { SystemLogsQueueInterceptor } from './system-logs-queue.interceptor';
import { SystemLogsRateGuard } from './system-logs-rate.guard';

function context(id?: string, sessionId = 'session'): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ user: id ? { id, sessionId } : undefined }),
      getResponse: () => ({ setHeader: jest.fn() }),
    }),
  } as unknown as ExecutionContext;
}

describe('Limites das consultas ao monitoramento', () => {
  afterEach(() => jest.useRealTimers());

  it('limita por conta, compartilha a cota entre sessões e a renova no fim da janela', () => {
    jest.useFakeTimers({ now: new Date('2026-12-03T00:00:00Z') });
    const guard = new SystemLogsRateGuard();
    expect(guard.canActivate(context())).toBe(false);

    for (let request = 0; request < 60; request += 1) {
      expect(guard.canActivate(context('admin'))).toBe(true);
    }
    jest.advanceTimersByTime(50_100);
    const overQuota = (): unknown => {
      try {
        return guard.canActivate(context('admin', 'another-session'));
      } catch (error) {
        return error;
      }
    };
    expect(overQuota()).toMatchObject({ status: 429, retryAfterSeconds: 10 });
    expect(guard.canActivate(context('other-admin'))).toBe(true);
    jest.advanceTimersByTime(9_900);
    expect(guard.canActivate(context('admin'))).toBe(true);
  });

  it('mantém duas consultas em execução e atende até oito da fila em ordem', async () => {
    const queue = new SystemLogsQueueInterceptor();
    const started: number[] = [];
    const releases = new Map<number, () => void>();
    const run = (id: number): Promise<number> => lastValueFrom(queue.intercept(context('admin'), {
      handle: () => from(new Promise<number>((resolve) => {
        started.push(id);
        releases.set(id, () => resolve(id));
      })),
    })) as Promise<number>;

    const accepted = Array.from({ length: 10 }, (_, id) => run(id));
    await expect(run(10)).rejects.toMatchObject({
      status: 503, retryAfterSeconds: 2, response: { code: 'LOGS_READ_QUEUE_FULL' },
    });
    expect(started).toEqual([0, 1]);

    for (let id = 0; id < 10; id += 1) {
      releases.get(id)!();
      await expect(accepted[id]).resolves.toBe(id);
    }
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('expira a espera sem executar a consulta e libera a vaga quando a operação falha', async () => {
    jest.useFakeTimers();
    const queue = new SystemLogsQueueInterceptor();
    let fail!: (error: Error) => void;
    let finish!: () => void;
    const first = lastValueFrom(queue.intercept(context('admin'), {
      handle: () => from(new Promise((_, reject) => { fail = reject; })),
    }));
    const second = lastValueFrom(queue.intercept(context('admin'), {
      handle: () => from(new Promise((resolve) => { finish = (): void => resolve('ok'); })),
    }));
    const skipped = jest.fn(() => from(Promise.resolve('expirou')));
    const pending = lastValueFrom(queue.intercept(context('admin'), { handle: skipped }));
    const timedOut = expect(pending).rejects.toMatchObject({
      status: 503, response: { code: 'LOGS_READ_QUEUE_TIMEOUT' },
    });

    await jest.advanceTimersByTimeAsync(2000);
    await timedOut;
    expect(skipped).not.toHaveBeenCalled();
    const error = expect(first).rejects.toThrow('falha prevista');
    fail(new Error('falha prevista'));
    await error;
    await expect(lastValueFrom(queue.intercept(context('admin'), {
      handle: () => from(Promise.resolve('recuperou')),
    }))).resolves.toBe('recuperou');
    finish();
    await expect(second).resolves.toBe('ok');
  });
});
