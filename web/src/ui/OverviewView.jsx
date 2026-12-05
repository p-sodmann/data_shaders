import React, { useMemo } from 'react';
import { REGISTRY, resolveOptions } from '../instruments/registry.js';
import { Module, Screen } from './device.jsx';
import { systemName } from '../config/systems.js';
import { useContainerCaption, useDeviceAlerts, useStations, useWorstState } from './hooks.js';

// The overview (ADR-0011): every system at a glance, one module each on the
// deck grid. A module carries the system's alarm lamp, its counts and a live
// station board of its stations; a press on it (or its number key) opens the
// system. Every system keeps running in the background, so nothing here loads.

// columns across, by how many systems there are
const across = (n) => (n <= 4 ? 2 : n <= 9 ? 3 : 4);

// grid placement of tile i of n on the 12 × 8 deck
export function tilePlace(i, n) {
  const cols = Math.min(across(n), n);
  const rows = Math.ceil(n / cols);
  const w = 12 / cols;
  const h = Math.max(1, Math.floor(8 / rows));
  const x = (i % cols) * w;
  const y = Math.floor(i / cols) * h;
  return { '--gc': `${x + 1} / span ${w}`, '--gr': `${y + 1} / span ${h}`, '--h': h };
}

// `extra`: one more tile after the systems (adding a system, ADR-0012), as
// (style) => element, placed on the grid like the others
export function OverviewView({ systems, onOpen, extra = null }) {
  const shown = systems.slice(0, extra ? 15 : 16); // 4 × 4 is as many as the deck holds
  const n = shown.length + (extra ? 1 : 0);
  return (
    <main className="deck overview">
      {shown.map((s, i) => (
        <SystemTile key={s.id} system={s} num={String(i + 1).padStart(2, '0')} style={tilePlace(i, n)} onOpen={onOpen} />
      ))}
      {extra && extra(tilePlace(shown.length, n))}
    </main>
  );
}

function SystemTile({ system, num, style, onOpen }) {
  const list = useStations(system.manager);
  const state = useWorstState(list);
  const ext = useDeviceAlerts(system.manager);
  // built once per system: the board reads the manager's live station list every frame
  const inst = useMemo(() => REGISTRY.stationBoard.create(system.manager.device, resolveOptions(REGISTRY.stationBoard, {})), [system.manager]);
  const nodes = list.reduce((n, s) => n + (s.store.hostCount ?? 0), 0);
  const docker = useContainerCaption(list);
  const counts = [`${list.length === 1 ? '1 station' : `${list.length} stations`}`, `${nodes} nodes`, docker].filter(Boolean).join(' · ');
  const name = systemName(system);
  const open = () => onOpen(system.id);
  return (
    <Module
      num={num}
      name={name}
      meta={counts}
      className={`panel systile ${state}`}
      style={style}
      role="button"
      tabIndex={-1}
      title={`Open ${name}`}
      onClick={open}
    >
      <div className="systile-lamps">
        <span className="lampwrap">
          <i className={`lamp ${state}`} />
          <span className="cap">{state === 'NOMINAL' ? 'Nominal' : state.toLowerCase()}</span>
        </span>
        {ext !== null && (
          <span className="lampwrap" title="Prometheus alerts without a station label">
            <i className={`lamp ${ext ? 'DEGRADED' : 'NOMINAL'}`} />
            <span className="cap">Ext</span>
          </span>
        )}
      </div>
      <Screen inst={inst} />
    </Module>
  );
}
