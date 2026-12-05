import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { RAW_RESPONSE_KEY } from '../decorators/raw-response.decorator';

export interface ApiResponse<T> {
  success: true;
  data: T;
  meta?: Record<string, unknown>;
}

@Injectable()
export class TransformInterceptor<T> implements NestInterceptor<
  T,
  ApiResponse<T>
> {
  intercept(
    context: ExecutionContext,
    next: CallHandler<T>,
  ): Observable<ApiResponse<T>> {
    const http = context.switchToHttp();
    const request = http.getRequest<any>();
    const reply = http.getResponse<any>();

    const requestId = request?.id || request?.headers?.['x-request-id'];
    if (requestId && reply?.header) {
      reply.header('x-request-id', requestId);
    }

    // Narrow opt-out for clients that consume raw bodies (business web).
    const raw =
      Reflect.getMetadata(RAW_RESPONSE_KEY, context.getHandler()) ??
      Reflect.getMetadata(RAW_RESPONSE_KEY, context.getClass());
    if (raw === true) {
      return next.handle() as Observable<any>;
    }

    return next.handle().pipe(
      map((data) => {
        if (
          data &&
          typeof data === 'object' &&
          'data' in data
        ) {
          return {
            success: true as const,
            meta: {},
            ...(data as any),
          };
        }
        return { success: true as const, data };
      }),
    );
  }
}
