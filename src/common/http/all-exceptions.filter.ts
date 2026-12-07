import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { Prisma } from '../../generated/prisma/client.js';
import type { AuthedRequest } from '../auth/decorators.js';
import { cleanForLog } from '../client-meta.js';

type ErrorBody = { statusCode: number; error: string; message: string | string[]; requestId?: string };

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

/**
 * Single error format for the whole API.
 *  - 4xx: the intended message only.
 *  - 503: the intended message (thrown on purpose, e.g. the SMS provider is down; still logged).
 *  - Other 5xx and anything unexpected: a generic message + requestId. Stack traces, SQL, Prisma
 *    details, file paths and library internals never reach the client (they go to server logs).
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<AuthedRequest>();
    const requestId = req.requestId;

    const body = this.toBody(exception, requestId);
    if (body.statusCode >= 500) {
      const stack = exception instanceof Error ? exception.stack : String(exception);
      this.logger.error(`rid=${requestId} ${req.method} ${cleanForLog(req.path)} → ${cleanForLog(stack, 4000)}`);
    }
    if (res.headersSent) return;
    res.status(body.statusCode).json(body);
  }

  private toBody(exception: unknown, requestId?: string): ErrorBody {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status >= 500 && status !== HttpStatus.SERVICE_UNAVAILABLE) return this.generic(requestId);
      const response = exception.getResponse();
      const message =
        typeof response === 'string'
          ? response
          : ((response as { message?: string | string[] }).message ?? STATUS_TEXT[status] ?? 'Error');
      return { statusCode: status, error: STATUS_TEXT[status] ?? 'Error', message };
    }

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') return { statusCode: 409, error: 'Conflict', message: 'Resource already exists' };
      if (exception.code === 'P2025') return { statusCode: 404, error: 'Not Found', message: 'Not Found' };
      return this.generic(requestId);
    }

    // body-parser errors (malformed JSON, too large, bad charset) carry a 4xx status.
    const status = (exception as { status?: unknown; statusCode?: unknown })?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const message =
        status === 413 ? 'Request body is too large' : status === 415 ? 'Unsupported content type' : 'Malformed request body';
      return { statusCode: status, error: STATUS_TEXT[status] ?? 'Bad Request', message };
    }

    return this.generic(requestId);
  }

  private generic(requestId?: string): ErrorBody {
    return { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, error: 'Internal Server Error', message: 'Something went wrong', requestId };
  }
}
