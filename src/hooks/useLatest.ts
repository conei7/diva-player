import { useInsertionEffect, useRef } from 'react';

/**
 * A ref that holds the latest committed value, for callbacks run by effects, listeners and timers.
 * It is updated during commit, before any layout effect or event can read it, not during render:
 * a render React throws away must not leak its value.
 */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useInsertionEffect(() => {
    ref.current = value;
  });
  return ref;
}
