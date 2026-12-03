import pino from 'pino';
import type { FastifyBaseLogger } from 'fastify';

export type DevOidcLogger = FastifyBaseLogger;

const DEFAULT_LEVEL = 'info';

// pino throws on a level it does not know (e.g. LOG_LEVEL=verbose), which
// used to abort startup over a cosmetic setting. 'silent' is valid but is not
// listed in pino.levels.values, so it is added explicitly.
function isKnownLevel(level: string): boolean {
  return level === 'silent' || Object.hasOwn(pino.levels.values, level);
}

export function createLogger(options?: { level?: string }): DevOidcLogger {
  const requested = options?.level ?? process.env.LOG_LEVEL ?? DEFAULT_LEVEL;
  const known = isKnownLevel(requested);
  const logger = pino({
    level: known ? requested : DEFAULT_LEVEL,
    base: { component: 'dev-oidc' },
  });
  if (!known) {
    logger.warn({ requested }, `unknown log level, falling back to "${DEFAULT_LEVEL}"`);
  }
  return logger;
}
