import { EventEmitter } from 'node:events';
import type { CallDto } from './types.js';

/** In-process fan-out of call changes to SSE subscribers. */
export class CallEventBus extends EventEmitter<{ call: [CallDto] }> {
  constructor() {
    super();
    this.setMaxListeners(0);
  }

  publish(call: CallDto): void {
    this.emit('call', call);
  }
}
