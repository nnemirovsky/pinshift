// Fans stored events out to whoever is listening right now: event streams and long polls.

import type { EventRow } from './store.ts';

type Listener = (event: EventRow) => void;

export class Hub {
  private readonly listeners = new Set<{ site_id: string | null; fn: Listener }>();

  /** `siteId` null listens to every site. Returns the function that stops listening. */
  subscribe(siteId: string | null, fn: Listener): () => void {
    const entry = { site_id: siteId, fn };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  publish(event: EventRow): void {
    for (const entry of [...this.listeners]) {
      if (entry.site_id !== null && entry.site_id !== event.site_id) continue;
      try {
        entry.fn(event);
      } catch {
        // One broken listener must not stop the others.
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}
