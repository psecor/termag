/**
 * The orchestrator's engine: one client from OPERATON_URL and
 * OPERATON_REST_PASSWORD, or null when they aren't set, which turns Agent
 * processes off whatever `agent-processes-enabled` says.
 */
import { operatonFromEnv } from '../../../config/env';
import { OperatonClient } from './client';

export * from './client';
export * from './types';
export * from './variables';

let engine: OperatonClient | null | undefined;

/** The configured engine, read from the environment once; null when there is none. */
export function getEngine(): OperatonClient | null {
  if (engine === undefined) {
    const config = operatonFromEnv(process.env);
    engine = config ? new OperatonClient(config) : null;
  }
  return engine;
}

export function engineConfigured(): boolean {
  return getEngine() !== null;
}

/** Tests only: read the environment again on the next call. */
export function resetEngineForTests(): void {
  engine = undefined;
}
