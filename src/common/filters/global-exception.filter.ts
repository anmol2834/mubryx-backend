import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';
import { AppException } from '../exceptions/app.exception';

/**
 * Standardised error response schema returned by every endpoint.
 *
 * Shape:
 * {
 *   "statusCode": 400,
 *   "message": "Validation failed",
 *   "error": "BAD_REQUEST",
 *   "timestamp": "2026-09-11T07:40:00.000Z",
 *   "path": "/api/v1/bookings",
 *   "requestId": "req_abc123",
 *   "details": [...]          // optional - present on validation / multi-field errors
 * }
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest>();

    const requestId = (request.headers['x-request-id'] as string) ?? 'unknown';
    const method = request.method ?? 'UNKNOWN';
    const url = request.url ?? '/';
    const isProduction = process.env['NODE_ENV'] === 'production';

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let errorCode = 'INTERNAL_ERROR';
    let message = 'An unexpected error occurred';
    let details: unknown[] | undefined;

    // -- 1. Custom AppException (domain errors) ----------------------
    if (exception instanceof AppException) {
      status = exception.getStatus();
      errorCode = exception.errorCode;
      message = exception.message;
      details = exception.details;

      // -- 2. NestJS / Fastify HttpException ----------------------------
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const response = exception.getResponse();
      errorCode = this.mapHttpStatusToCode(status);

      if (typeof response === 'object' && response !== null) {
        const r = response as Record<string, unknown>;

        // Preserve domain-specific errorCode / code when services throw
        // e.g. new BadRequestException({ message, errorCode }) or ConflictException({ code, message }).
        if (typeof r['errorCode'] === 'string') {
          errorCode = r['errorCode'];
        } else if (typeof r['code'] === 'string') {
          errorCode = r['code'];
        }

        if (Array.isArray(r['message'])) {
          // class-validator validation pipe errors
          errorCode = 'VALIDATION_ERROR';
          message = 'Validation failed';
          details = r['message'] as unknown[];
        } else {
          message = (r['message'] as string) ?? exception.message;
          // Field-level domain errors, e.g. new BadRequestException({ field, message }).
          if (Array.isArray(r['details'])) {
            // Multi-field domain errors, e.g. { message, errorCode, details: [{ field, message }] }.
            details = r['details'] as unknown[];
          } else if (typeof r['field'] === 'string') {
            details = [{ field: r['field'], message }];
          }
        }
      } else {
        message = exception.message;
      }

      // -- 3. Prisma known errors --------------------------------------
    } else if (exception instanceof PrismaClientKnownRequestError) {
      const prismaResult = this.mapPrismaError(exception);
      status = prismaResult.status;
      errorCode = prismaResult.errorCode;
      message = prismaResult.message;

      this.logger.warn(
        'Prisma error [' + exception.code + ']: ' + exception.message,
        { requestId, method, url },
      );

      // -- 4. Generic Error (catch-all) --------------------------------
    } else if (exception instanceof Error) {
      this.logger.error(
        'Unhandled error [' +
          requestId +
          '] ' +
          method +
          ' ' +
          url +
          ': ' +
          exception.message,
        exception.stack,
      );
      // Never leak internal Prisma/database invocation errors or file paths to clients
      const isInternalDbError =
        exception.name?.startsWith('PrismaClient') ||
        /invocation in\s+/i.test(exception.message) ||
        /Invalid `[^`]+` invocation/i.test(exception.message);

      if (isProduction || isInternalDbError) {
        message = 'An unexpected error occurred. Please try again.';
      } else {
        message = exception.message;
      }

      // -- 5. Unknown thrown value --------------------------------------
    } else {
      this.logger.error(
        'Non-Error thrown [' +
          requestId +
          '] ' +
          method +
          ' ' +
          url +
          ': ' +
          String(exception),
      );
    }

    // Log all server errors (5xx) with full stack trace
    if (
      status >= HttpStatus.INTERNAL_SERVER_ERROR &&
      exception instanceof Error
    ) {
      this.logger.error(
        '[' +
          requestId +
          '] ' +
          method +
          ' ' +
          url +
          ' -> ' +
          status +
          ' ' +
          errorCode +
          ': ' +
          exception.message,
        exception.stack,
      );
    }

    // Log client errors (4xx) at warn level for operational visibility.
    // Excludes 404s on health/readiness probes and favicon to reduce noise.
    if (
      status >= 400 &&
      status < 500 &&
      !(status === HttpStatus.NOT_FOUND && /^\/(health|favicon)/.test(url))
    ) {
      this.logger.warn(
        '[' +
          requestId +
          '] ' +
          method +
          ' ' +
          url +
          ' -> ' +
          status +
          ' ' +
          errorCode +
          ': ' +
          message,
      );
    }

    void reply.status(status).send({
      statusCode: status,
      message,
      error: errorCode,
      timestamp: new Date().toISOString(),
      path: url,
      requestId,
      ...(details ? { details } : {}),
    });
  }

  // -- Helpers --------------------------------------------------------

  private mapHttpStatusToCode(status: HttpStatus): string {
    const map: Record<number, string> = {
      400: 'BAD_REQUEST',
      401: 'UNAUTHORIZED',
      403: 'FORBIDDEN',
      404: 'NOT_FOUND',
      409: 'CONFLICT',
      422: 'UNPROCESSABLE_ENTITY',
      429: 'RATE_LIMIT_EXCEEDED',
      500: 'INTERNAL_ERROR',
      503: 'SERVICE_UNAVAILABLE',
    };
    return map[status] ?? 'HTTP_ERROR';
  }

  /**
   * Maps well-known Prisma error codes to appropriate HTTP statuses so they
   * produce meaningful client responses instead of generic 500s.
   */
  private mapPrismaError(error: PrismaClientKnownRequestError): {
    status: HttpStatus;
    errorCode: string;
    message: string;
  } {
    switch (error.code) {
      case 'P2002': // Unique constraint violation
        return {
          status: HttpStatus.CONFLICT,
          errorCode: 'DUPLICATE_ENTRY',
          message: 'A record with the given data already exists.',
        };
      case 'P2034': // Transaction write conflict or deadlock
      case 'P2028': // Transaction API error / rollback due to concurrent race
        return {
          status: HttpStatus.CONFLICT,
          errorCode: 'TRANSACTION_CONFLICT',
          message:
            'This operation could not be completed due to a concurrent conflict. Please retry.',
        };
      case 'P2025': // Record not found
        return {
          status: HttpStatus.NOT_FOUND,
          errorCode: 'RESOURCE_NOT_FOUND',
          message: 'The requested resource was not found.',
        };
      case 'P2003': // Foreign key constraint failure
        return {
          status: HttpStatus.BAD_REQUEST,
          errorCode: 'INVALID_REFERENCE',
          message: 'The referenced resource does not exist.',
        };
      case 'P2014': // Relation violation
        return {
          status: HttpStatus.BAD_REQUEST,
          errorCode: 'RELATION_VIOLATION',
          message: 'The change would violate a required relation.',
        };
      default:
        return {
          status: HttpStatus.INTERNAL_SERVER_ERROR,
          errorCode: 'DATABASE_ERROR',
          message: 'A database error occurred.',
        };
    }
  }
}
