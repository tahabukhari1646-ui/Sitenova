// Stage L1: "at most N tasks at once", with no new package. Tasks beyond the
// limit wait in arrival order and start as soon as a running one finishes,
// whether it succeeded or failed.
export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer.`);
  }
}

export function createLimiter(maxConcurrent: number): Limiter {
  assertPositiveInteger(maxConcurrent, "maxConcurrent");
  let running = 0;
  const waiting: (() => void)[] = [];

  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running < maxConcurrent) {
      running++;
    } else {
      // A finishing task hands its slot straight to us (running unchanged),
      // so a newcomer can never jump the queue in between.
      await new Promise<void>((resolve) => waiting.push(resolve));
    }

    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

// A separate limit per key (e.g. per hostname: "at most 2 requests to the same
// website at once"). Each key's limiter is created on first use and dropped
// once idle, so a scan touching many websites does not keep them all.
export function createKeyedLimiter(maxPerKey: number) {
  assertPositiveInteger(maxPerKey, "maxPerKey");
  const limiters = new Map<string, { limit: Limiter; active: number }>();

  return async <T>(key: string, task: () => Promise<T>): Promise<T> => {
    let entry = limiters.get(key);
    if (!entry) {
      entry = { limit: createLimiter(maxPerKey), active: 0 };
      limiters.set(key, entry);
    }
    entry.active++;
    try {
      return await entry.limit(task);
    } finally {
      entry.active--;
      if (entry.active === 0) limiters.delete(key);
    }
  };
}
