export class NoteSaveQueue {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly delayMs: number) {}

  schedule(key: string, save: () => Promise<void>): void {
    this.cancel(key);
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      void this.run(key, save).catch(() => undefined);
    }, this.delayMs));
  }

  private cancel(key: string): void {
    const timer = this.timers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(key);
  }

  run(key: string, save: () => Promise<void>): Promise<void> {
    this.cancel(key);
    const previous = this.inFlight.get(key);
    const next = (previous ? previous.then(save, save) : Promise.resolve().then(save))
      .finally(() => {
        if (this.inFlight.get(key) === next) this.inFlight.delete(key);
      });
    this.inFlight.set(key, next);
    return next;
  }
}
