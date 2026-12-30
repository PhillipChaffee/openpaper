import { vi } from "vitest";

/**
 * Supply explicit reflow and removal notifications to the bound reader.
 * @returns Callbacks and disconnect probe for lifecycle assertions.
 */
export function observers() {
  const disconnect = vi.fn();
  const callbacks: (() => void)[] = [];
  class Observer {
    constructor(callback: () => void) {
      callbacks.push(callback);
    }
    observe = vi.fn();
    disconnect = disconnect;
  }
  vi.stubGlobal("MutationObserver", Observer);
  vi.stubGlobal("ResizeObserver", Observer);
  return { disconnect, callbacks };
}
