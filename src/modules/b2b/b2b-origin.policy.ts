import { B2bConfig } from './b2b.config';

/**
 * The global CORS policy reflects broad origins (and `*` when CORS_ORIGINS is
 * a wildcard). For /b2b routes we narrow it: if the request's Origin is not an
 * exact B2B web origin, the CORS response headers are removed, so the browser
 * neither completes the preflight nor exposes the response to that page.
 * (The B2bAccessGuard independently rejects the request server-side.)
 */
export function registerB2bOriginPolicy(fastify: any, config: B2bConfig): void {
  const prefix = config.cookiePath; // e.g. /api/v1/b2b
  fastify.addHook('onSend', async (request: any, reply: any, payload: any) => {
    const rawUrl: string = request.url || request.raw?.url || '';
    const url = rawUrl.replace(/\/{2,}/g, '/');
    if (
      url === prefix ||
      url.startsWith(`${prefix}/`) ||
      url.startsWith(`${prefix}?`)
    ) {
      reply.header('Vary', 'Origin');
      if (!config.isAllowedOrigin(request.headers?.origin)) {
        reply.removeHeader('access-control-allow-origin');
        reply.removeHeader('access-control-allow-credentials');
        reply.removeHeader('access-control-allow-methods');
        reply.removeHeader('access-control-allow-headers');
        reply.removeHeader('access-control-expose-headers');
      }
    }
    return payload;
  });
}
