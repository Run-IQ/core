import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VERSION } from '../../src/index.js';
import { engineProofComponents } from '../../src/utils/version.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

describe('VERSION', () => {
  it('is the package version', () => {
    expect(VERSION).toBe(pkg.version);
  });
});

describe('engine proof components', () => {
  it('records the host tzdata release', () => {
    expect(engineProofComponents({ process: { versions: { tz: '2026c' } } })).toEqual([
      { name: 'tzdata', version: '2026c', declaredBy: 'engine' },
    ]);
  });

  it('records unknown when the host does not name tzdata', () => {
    expect(engineProofComponents({ process: { versions: {} } })).toEqual([
      { name: 'tzdata', version: 'unknown', declaredBy: 'engine' },
    ]);
    expect(engineProofComponents(null)).toEqual([
      { name: 'tzdata', version: 'unknown', declaredBy: 'engine' },
    ]);
  });
});
