import type { MiddlewareHandler } from 'hono';

// Sensitive responses include redirects and failures as well as successful reads.
// Set the policy on the final response, including early middleware returns.
export const preventApiCaching: MiddlewareHandler = async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
};
