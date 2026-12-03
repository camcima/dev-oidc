import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@/logger.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('createLogger', () => {
  it('honours a valid LOG_LEVEL', () => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    expect(createLogger().level).toBe('debug');
  });

  it('accepts "silent", which is not in pino.levels.values', () => {
    vi.stubEnv('LOG_LEVEL', 'silent');
    expect(createLogger().level).toBe('silent');
  });

  it('falls back to info instead of throwing on an unknown LOG_LEVEL', () => {
    // pino throws "unknown level" for these, which used to crash startup.
    vi.stubEnv('LOG_LEVEL', 'verbose');
    expect(createLogger().level).toBe('info');
  });

  it('falls back to info for an unknown explicit level option', () => {
    expect(createLogger({ level: 'loud' }).level).toBe('info');
  });
});
