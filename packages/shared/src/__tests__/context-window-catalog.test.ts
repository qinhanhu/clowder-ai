import { describe, expect, it } from 'vitest';
import { getContextWindowFallback } from '../context-window-catalog.js';

describe('getContextWindowFallback', () => {
  it('resolves active Gemini 3/4 model IDs and migrated AGY display labels to 1M', () => {
    const expected1M = [
      'gemini-3-flash',
      'gemini-3-flash-preview',
      'gemini-3.1-pro',
      'gemini-3.1-pro-preview',
      'gemini-3.1-pro-high',
      'gemini-3.5-flash',
      'gemini-3.6-flash',
      'gemini-3.7-flash',
      'gemini-3.8-flash',
      'gemini-3.8-flash-high',
      'gemini-4-neon',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'gemini-4-neon[1m]',
      'gemini-4-argon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-4-argon-high',
      'gemini-4-carbon-medium',
      'gemini-4-hydrogen-low',
      'google/gemini-4-neon-high',
      'google/gemini-4-neon-xhigh',
      'Gemini 3.1 Pro (High)',
      'Gemini 3.1 Pro (Low)',
      'Gemini 3.5 Flash (High)',
      'Gemini 3.6 Flash (High)',
      'Gemini 3.8 Flash (High)',
      'Gemini 4 Neon (High)',
      'Gemini 4 Neon (XHigh)',
      'Gemini 4 Argon (High)',
      'google/Gemini 3.1 Pro (High)',
    ];
    for (const model of expected1M) {
      expect(getContextWindowFallback(model), model).toBe(1_000_000);
    }
  });

  it('leaves unverified or unknown models unresolved without over-matching', () => {
    for (const model of [
      '',
      'unknown-model',
      'provider/CONSTRUCTOR',
      'constructor',
      '__proto__',
      'Claude Fable 5 (Custom)',
      'claude-opus-5-5-high',
      'Claude Opus 5.5 (High)',
      'gemini-3.1-promax',
      'google/gemini-3.1-promax',
      'gemini-4-neonatal',
      'google/gemini-4-neonatal',
      'Gemini 3.1 ProMax',
      'Gemini 4 Neonatal (High)',
      'Gemini 3.9 Flash (High)',
    ]) {
      expect(getContextWindowFallback(model), model).toBeUndefined();
    }
  });
});
