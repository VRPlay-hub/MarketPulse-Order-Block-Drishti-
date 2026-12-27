import React, { useEffect, useRef, useState } from 'react';

export type PriceFlashDirection = 'up' | 'down' | null;

/**
 * Tracks a numeric market price across refreshes and emits 'up' or 'down'
 * for `durationMs` (default 400ms) strictly when the value genuinely changes.
 * Never flashes on initial load or unchanged values.
 */
export function usePriceFlash(value: number | null | undefined, durationMs = 400): PriceFlashDirection {
  const prevRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const [direction, setDirection] = useState<PriceFlashDirection>(null);

  useEffect(() => {
    const valid = typeof value === 'number' && Number.isFinite(value) && value > 0;
    if (!valid) return;

    const prev = prevRef.current;
    prevRef.current = value;

    if (prev === null || prev === value) return;

    const nextDir: PriceFlashDirection = value > prev ? 'up' : 'down';
    setDirection(nextDir);

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setDirection(null);
      timerRef.current = null;
    }, durationMs);
  }, [value, durationMs]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return direction;
}

export function usePriceFlashClass(value: number | null | undefined, durationMs = 400): string {
  const dir = usePriceFlash(value, durationMs);
  if (dir === 'up') return 'mp-flash-up';
  if (dir === 'down') return 'mp-flash-down';
  return '';
}

interface PriceFlashProps {
  value: number | null | undefined;
  children: React.ReactNode;
  className?: string;
  durationMs?: number;
}

/**
 * Subtle inline highlight wrapper that briefly tints emerald on uptick or rose on downtick.
 * Respects prefers-reduced-motion via CSS and leaves daily % change colour untouched.
 */
export const PriceFlash: React.FC<PriceFlashProps> = ({
  value,
  children,
  className = '',
  durationMs = 400
}) => {
  const flashClass = usePriceFlashClass(value, durationMs);
  return (
    <span className={`inline-block transition-colors px-0.5 -mx-0.5 ${flashClass} ${className}`}>
      {children}
    </span>
  );
};
