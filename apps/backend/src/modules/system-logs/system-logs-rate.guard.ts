import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { BackpressureException } from '../../shared/http/backpressure.exception';
import { AuthenticatedUser } from '../auth/authenticated-user.interface';

const requestLimit = 60;
const windowMs = 60_000;
const maxTrackedAccounts = 2048;

@Injectable()
export class SystemLogsRateGuard implements CanActivate {
  private readonly windows = new Map<string, { count: number; until: number }>();

  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest<Request>();
    const id = (user as AuthenticatedUser | undefined)?.id;
    if (!id) return false;

    const now = Date.now();
    const current = this.windows.get(id);
    if (current && now < current.until) {
      if (current.count >= requestLimit) this.reject(current.until - now);
      current.count += 1;
      return true;
    }

    if (!current && this.windows.size >= maxTrackedAccounts) {
      let nextExpiry = now + windowMs;
      for (const [account, window] of this.windows) {
        if (window.until <= now) this.windows.delete(account);
        else nextExpiry = Math.min(nextExpiry, window.until);
      }
      if (this.windows.size >= maxTrackedAccounts) this.reject(nextExpiry - now);
    }

    this.windows.set(id, { count: 1, until: now + windowMs });
    return true;
  }

  private reject(remainingMs: number): never {
    throw new BackpressureException(
      'LOGS_RATE_LIMITED',
      'Limite de consultas aos logs atingido. Aguarde e tente novamente.',
      HttpStatus.TOO_MANY_REQUESTS,
      Math.max(1, Math.ceil(remainingMs / 1000)),
    );
  }
}
