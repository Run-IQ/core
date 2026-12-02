// A named import: the bundler inlines only this field, not the whole package.json.
import { version } from '../../package.json';
import type { ProofComponent } from '@run-iq/spec';
import { handleThrown } from './reflect.js';

/** This package's version, read from package.json at build time. */
export const VERSION: string = version;

/**
 * The engine component recorded in a proof for the host's civil-time decisions. The host is
 * deliberately supplied as data so the missing-release path is testable without changing the
 * process or the captured intrinsics.
 */
export function engineProofComponents(host: unknown = globalThis): ProofComponent[] {
  let release: unknown;
  try {
    release = (host as { process?: { versions?: { tz?: unknown } } }).process?.versions?.tz;
  } catch (thrown) {
    handleThrown(thrown);
    release = undefined;
  }
  return [
    {
      name: 'tzdata',
      version: typeof release === 'string' && release !== '' ? release : 'unknown',
      declaredBy: 'engine',
    },
  ];
}
