import { readFile } from 'node:fs/promises';
import { ConfigSchema, type Config } from '@/config/schema.js';

/**
 * A config file as written and as parsed. Admin edits change `document`, the
 * user's own JSON, so writing it back keeps their layout and leaves out the
 * defaults that `config` fills in.
 */
export interface ConfigDocument {
  text: string;
  document: unknown;
  config: Config;
}

/** Validates a parsed JSON document exactly as loading the file would. */
export function parseConfig(document: unknown): Config {
  const result = ConfigSchema.safeParse(document);
  if (!result.success) {
    throw new Error(`dev-oidc: config validation failed:\n${result.error.message}`);
  }
  return result.data;
}

export async function readConfigDocument(filePath: string): Promise<ConfigDocument> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT') {
      throw new Error(`dev-oidc: config file not found at ${filePath}`, { cause: error });
    }
    throw error;
  }

  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`dev-oidc: invalid JSON in ${filePath}: ${message}`, { cause: error });
  }

  return { text, document, config: parseConfig(document) };
}

export async function loadConfig(filePath: string): Promise<Config> {
  return (await readConfigDocument(filePath)).config;
}
