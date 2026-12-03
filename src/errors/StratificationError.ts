import { PPEError } from './PPEError.js';
import { strings } from './args.js';
import { markEngineError, sealEngineError } from './engineError.js';

export class StratificationError extends PPEError {
  public readonly kind = 'cycle' as const;
  public readonly ruleIds: readonly string[];
  public readonly outputs: readonly string[];

  constructor(ruleIds: readonly string[]) {
    ruleIds = [...strings('StratificationError', 0, ruleIds)].sort();
    super(`Stratification cycle: ${ruleIds.join(', ')}`, 'STRATIFICATION');
    this.name = 'StratificationError';
    this.ruleIds = Object.freeze([...ruleIds]);
    this.outputs = Object.freeze([]);
    sealEngineError(this, new.target, StratificationError);
  }
}

markEngineError(StratificationError);
