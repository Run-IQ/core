import type { Snapshot } from '../types/snapshot.js';
import { callCaller } from '../engine/callerCopy.js';
import type { CapturedAdapter } from '../engine/callerCopy.js';
import { CallbackError } from '../errors/CallbackError.js';
import { SnapshotFailureError } from '../errors/SnapshotFailureError.js';
import { handleThrown } from '../utils/reflect.js';

export class SnapshotManager {
  constructor(
    /** The adapter as `captureAdapter` holds it: its answers are gated there, never awaited raw. */
    private readonly adapter: CapturedAdapter | null,
    private readonly strict: boolean,
    private readonly onSnapshotError?: ((error: unknown) => void) | undefined,
  ) {}

  async exists(requestId: string): Promise<boolean> {
    if (!this.adapter) return false;
    // A failing existence check cannot say whether the request was seen: the evaluation fails, with
    // the adapter's failure as bounded text, never the object the adapter threw.
    try {
      return await this.adapter.exists(requestId);
    } catch (error) {
      handleThrown(error);
      throw new SnapshotFailureError(error, 'exists');
    }
  }

  async save(snapshot: Snapshot): Promise<string> {
    if (!this.adapter) {
      return snapshot.id;
    }

    try {
      await this.adapter.save(snapshot);
    } catch (error) {
      handleThrown(error);
      // The engine's own error, frozen, with the adapter's failure as bounded text in `cause`: the
      // caller in strict mode, `onSnapshotError` in lenient mode, receive the same (MR3).
      const failure = new SnapshotFailureError(error, 'save');
      if (this.strict) throw failure;
      // Lenient mode: notify via callback if provided, then return snapshot id
      if (this.onSnapshotError) {
        try {
          // Synchronous, like the plugin hooks: a thenable it returns is a breach, never awaited,
          // its rejection handled, and the process never sees an unhandled one (AI2).
          callCaller(this.onSnapshotError as (...args: never[]) => unknown, undefined, [failure]);
        } catch (thrown) {
          handleThrown(thrown);
          throw new CallbackError('onSnapshotError', thrown);
        }
      }
    }
    return snapshot.id;
  }
}
