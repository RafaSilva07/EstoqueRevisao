import { CallHandler, ExecutionContext, HttpStatus, Injectable, NestInterceptor } from '@nestjs/common';
import { Response } from 'express';
import { from, lastValueFrom, Observable } from 'rxjs';
import { BackpressureException } from '../../shared/http/backpressure.exception';

const parallelReads = 2;
const queueLimit = 8;
const maxWaitMs = 2000;

@Injectable()
export class SystemLogsQueueInterceptor implements NestInterceptor<unknown, unknown> {
  private activeReads = 0;
  private readonly pending: Array<() => void> = [];

  intercept(context: ExecutionContext, next: CallHandler<unknown>): Observable<unknown> {
    context.switchToHttp().getResponse<Response>().setHeader('Cache-Control', 'no-store');
    return from(this.run(() => lastValueFrom(next.handle())));
  }

  private async run(read: () => Promise<unknown>): Promise<unknown> {
    await this.acquire();
    try {
      return await read();
    } finally {
      const next = this.pending.shift();
      if (next) next();
      else this.activeReads -= 1;
    }
  }

  private async acquire(): Promise<void> {
    if (this.activeReads < parallelReads) {
      this.activeReads += 1;
      return;
    }
    if (this.pending.length >= queueLimit) {
      throw this.unavailable('LOGS_READ_QUEUE_FULL');
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.splice(this.pending.indexOf(start), 1);
        reject(this.unavailable('LOGS_READ_QUEUE_TIMEOUT'));
      }, maxWaitMs);
      const start = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.pending.push(start);
    });
  }

  private unavailable(code: string): BackpressureException {
    return new BackpressureException(
      code,
      'O monitoramento está ocupado. Tente novamente em instantes.',
      HttpStatus.SERVICE_UNAVAILABLE,
      Math.ceil(maxWaitMs / 1000),
    );
  }
}
