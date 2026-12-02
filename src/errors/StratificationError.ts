import { PPEError } from './PPEError.js';
import { strings } from './args.js';
import { markEngineError, sealEngineError } from './engineError.js';

export class StratificationError extends PPEError {
  public readonly kind = 'cycle' as const;
  public readonly labels: readonly string[];
  public readonly outputs: readonly string[];

  constructor(labels: readonly string[]) {
    labels = [...strings('StratificationError', 0, labels)].sort();
    super(`Stratification cycle: ${labels.join(', ')}`, 'STRATIFICATION');
    this.name = 'StratificationError';
    this.labels = Object.freeze([...labels]);
    this.outputs = Object.freeze([]);
    sealEngineError(this, new.target, StratificationError);
  }
}

markEngineError(StratificationError);
