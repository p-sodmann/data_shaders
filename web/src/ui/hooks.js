import { useCallback, useRef, useSyncExternalStore } from 'react';
import { worstStation } from '../station/manager.js';

export const noStore = { subscribe: () => () => {}, getSnapshot: () => null };

// The worst state across these stations, for an alarm lamp: store.status, so a
// STALE station darkens it and an external alert lights it amber. Re-renders
// when any station's store notifies.
export function useWorstState(list) {
  const subscribe = useCallback(
    (fn) => {
      const offs = list.map((s) => s.store.subscribe(fn));
      return () => offs.forEach((off) => off());
    },
    [list],
  );
  return useSyncExternalStore(subscribe, () => worstStation(list)?.store.status ?? 'NOMINAL');
}

// A manager's current station list (ADR-0011: every system has its own).
export function useStations(manager) {
  return useSyncExternalStore(manager.subscribe, manager.getSnapshot).list;
}

// Every station of every system, as one list that keeps its identity until a
// manager publishes a new one.
export function useAllStations(systems) {
  const cache = useRef({ parts: [], list: Object.freeze([]) });
  const subscribe = useCallback(
    (fn) => {
      const offs = systems.map((s) => s.manager.subscribe(fn));
      return () => offs.forEach((off) => off());
    },
    [systems],
  );
  const get = () => {
    const parts = systems.map((s) => s.manager.getSnapshot().list);
    const c = cache.current;
    if (parts.length !== c.parts.length || parts.some((p, i) => p !== c.parts[i])) {
      cache.current = { parts, list: Object.freeze(parts.flat()) };
    }
    return cache.current.list;
  };
  return useSyncExternalStore(subscribe, get);
}

// Whether a manager's alerts without a station label are firing: null without
// a Prometheus station (no lamp).
export function useDeviceAlerts(manager) {
  return useSyncExternalStore(manager.subscribe, () => {
    const a = manager.device.alerts;
    return a ? a.external.length > 0 : null;
  });
}

// "n/m containers ok" over a system's stations (ADR-0013), or '' without any.
export function useContainerCaption(list) {
  const subscribe = useCallback(
    (fn) => {
      const offs = list.map((s) => s.store.subscribe(fn));
      return () => offs.forEach((off) => off());
    },
    [list],
  );
  return useSyncExternalStore(subscribe, () => {
    const all = list.flatMap((s) => s.store.containers ?? []);
    if (!all.length) return '';
    const ok = all.filter((c) => c.level === 0).length;
    return `${ok}/${all.length} containers ok`;
  });
}
