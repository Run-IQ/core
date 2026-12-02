import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// 9M1 MC3 and MC4: source checks over `src/`.

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
  });
const SOURCES = walk(join(__dirname, '..', '..', 'src'));
const lines = (text: string): Array<[number, string]> =>
  text.split('\n').map((line, index) => [index + 1, line]);

/** The reasons of R9: core reports each as a pending ERROR, never as an exclusion. */
const DEPRECATED = [
  'DSL_ERROR',
  'CONDITION_TIMEOUT',
  'DSL_NOT_FOUND',
  'INVALID_PARAMS',
  'CHECKSUM_MISMATCH',
  'INVALID_RULE',
  'OUTPUT_MISMATCH',
  'MODEL_ERROR',
];
const deprecatedReason = new RegExp(`reason:\\s*'(${DEPRECATED.join('|')})'`);
const truthiness =
  /\bBoolean\(|!\s*(verdict|truth|verdictValue)\b|\bif\s*\(\s*(verdict|truth)\s*\)/;

const offending = (pattern: RegExp, text: string, file: string): string[] =>
  lines(text)
    .filter(([, line]) => pattern.test(line))
    .map(([number, line]) => `${file}:${number}: ${line.trim()}`);

describe('MC4: no deprecated exclusion written by core', () => {
  it('the checker flags a planted line', () => {
    expect(offending(deprecatedReason, "  reason: 'OUTPUT_MISMATCH',", 'x.ts')).toHaveLength(1);
    expect(offending(deprecatedReason, "  reason: 'CONDITION_FALSE',", 'x.ts')).toHaveLength(0);
  });

  it('src/ never builds an exclusion with a reason of R9', () => {
    const found = SOURCES.flatMap((file) =>
      offending(deprecatedReason, readFileSync(file, 'utf8'), file),
    );
    expect(found).toEqual([]);
  });
});

describe('MC3: no truthiness on a verdict', () => {
  it('the checker flags a planted line', () => {
    expect(offending(truthiness, 'if (!verdict) return;', 'x.ts')).toHaveLength(1);
    expect(offending(truthiness, 'return Boolean(result);', 'x.ts')).toHaveLength(1);
    expect(offending(truthiness, 'if (verdict === true) go();', 'x.ts')).toHaveLength(0);
  });

  it('src/ has no Boolean() nor a negation of a verdict', () => {
    const found = SOURCES.flatMap((file) =>
      offending(truthiness, readFileSync(file, 'utf8'), file),
    );
    expect(found).toEqual([]);
  });
});
