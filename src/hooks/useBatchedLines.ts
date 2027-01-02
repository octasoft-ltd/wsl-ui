import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Collects streamed lines and publishes them in small time slices. A chatty
 * `docker logs --follow` or pull can emit hundreds of lines per second; one
 * React state update per line would re-render the whole dialog (and previously
 * the whole page) for each one. Coalescing keeps the UI responsive while the
 * line text itself stays unchanged.
 */
export function useBatchedLines(cap: number, flushMs = 80) {
  const [lines, setLines] = useState<string[]>([]);
  const pending = useRef<string[]>([]);
  const timer = useRef<number | null>(null);

  const flush = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    if (pending.current.length === 0) return;
    const batch = pending.current;
    pending.current = [];
    setLines((current) => {
      const next = current.concat(batch);
      return next.length > cap ? next.slice(next.length - cap) : next;
    });
  }, [cap]);

  const push = useCallback(
    (line: string) => {
      pending.current.push(line);
      if (timer.current === null) {
        timer.current = window.setTimeout(() => {
          timer.current = null;
          flush();
        }, flushMs);
      }
    },
    [flush, flushMs],
  );

  const clear = useCallback(() => {
    pending.current = [];
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    setLines([]);
  }, []);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  return { lines, push, flush, clear };
}
