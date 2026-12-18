import { inspectAgyLogin } from '../agy-account.js';

// Only the managed AGY CLI uses fileAccount. Leave a margin for early renewal.
const refreshWindowMs = 5 * 60_000;

export function canShareFileAccountStartup(home: string): boolean {
  if (inspectAgyLogin(home, Date.now() + refreshWindowMs) === 'ready') return true;
  const status = inspectAgyLogin(home);
  if (status !== 'ready' && status !== 'refreshable') throw new Error('Native account login unavailable');
  return false;
}
