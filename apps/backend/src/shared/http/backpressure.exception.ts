import { HttpException } from '@nestjs/common';

export class BackpressureException extends HttpException {
  constructor(code: string, message: string, status: number, readonly retryAfterSeconds: number) {
    super({ code, message }, status);
  }
}
