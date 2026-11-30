import { defineMiddleware } from 'astro:middleware';
import { isBlockedImageEndpointPath } from './lib/blocked-image-path';

export const onRequest = defineMiddleware(async (context, next) => {
  if (isBlockedImageEndpointPath(context.url.pathname)) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }
  return next();
});
