import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { OVERVIEW, systemName } from '../config/systems.js';
import { useStations, useWorstState } from './hooks.js';
import { Field } from './service/controls.jsx';

// The System plate in the header (ADR-0011): it names what is on screen, and a
// press drops down the list of systems, overview first, each with its lamp.
// With the housing open (`manage`) the list also adds, renames and removes
// systems; a display opened from a link has a fixed list. On a MARS server
// (ADR-0012) New system goes to the overview's Add system tile (`onAdd`),
// systems move up and down, and the last one may go too.

const CONFIRM_MS = 3000;

export function SystemMenu({ rack, active, cap, onOpen, onAdd, manage = false, openOnManage = false }) {
  const systems = useSyncExternalStore(rack.subscribe, rack.getSystems);
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const ref = useRef(null);
  const current = systems.find((s) => s.id === active);
  const editable = manage && !rack.fixed;

  // a press anywhere else, or Escape, folds the list away
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => {
      if (!ref.current?.contains(e.target)) setOpen(false);
    };
    const esc = (e) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation(); // Escape folds the list, not the housing
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', away);
    window.addEventListener('keydown', esc, true);
    return () => {
      window.removeEventListener('pointerdown', away);
      window.removeEventListener('keydown', esc, true);
    };
  }, [open]);
  // the overview's E key opens the list straight away
  useEffect(() => {
    if (openOnManage) setOpen(manage);
  }, [openOnManage, manage]);
  useEffect(() => {
    if (!open) {
      setRenaming(null);
      setConfirm(null);
    }
  }, [open]);
  useEffect(() => {
    if (!confirm) return undefined;
    const id = setTimeout(() => setConfirm(null), CONFIRM_MS);
    return () => clearTimeout(id);
  }, [confirm]);

  const pick = (id) => {
    setOpen(false);
    onOpen(id);
  };
  // a server's answer comes later; a refusal goes to the console, the list stays as it is
  const later = (p) => Promise.resolve(p).catch((e) => console.warn(`[MARS] systems: ${e.message}`));
  const remove = (id) => {
    if (confirm !== id) return setConfirm(id);
    setConfirm(null);
    later(rack.remove(id));
  };
  const add = () => {
    if (rack.server) {
      setOpen(false);
      return onAdd?.();
    }
    // named right away; a press on it then opens it
    const id = rack.add(`SYSTEM ${systems.length + 1}`);
    if (id) setRenaming(id);
  };

  return (
    <div className={`plate sysplate${open ? ' open' : ''}`} ref={ref}>
      <button className="sysplate-btn" onClick={() => setOpen((o) => !o)} tabIndex={-1} aria-haspopup="listbox" aria-expanded={open}>
        <span className="cap">{cap}</span>
        <span className="plate-val">
          {current ? systemName(current).toUpperCase() : 'OVERVIEW'}
          {systems.length > 1 || editable ? <i className="sysplate-mark">▾</i> : null}
        </span>
      </button>
      {open && (
        <ul className="sysmenu" role="listbox">
          <li className={`sysrow${active === OVERVIEW ? ' on' : ''}`}>
            <button className="sysrow-pick" onClick={() => pick(OVERVIEW)} tabIndex={-1}>
              <span className="num">00</span>
              <span className="name">Overview</span>
              <span className="meta">{systems.length} systems</span>
            </button>
          </li>
          {systems.map((s, i) => (
            <li key={s.id} className={`sysrow${active === s.id ? ' on' : ''}`}>
              {renaming === s.id ? (
                <span className="sysrow-pick renaming">
                  <span className="num">{String(i + 1).padStart(2, '0')}</span>
                  <Field
                    value={systemName(s)}
                    maxLength={24}
                    autoFocus
                    onCommit={(name) => {
                      later(rack.rename(s.id, name));
                      setRenaming(null);
                    }}
                    onCancel={() => setRenaming(null)}
                  />
                </span>
              ) : (
                <button className="sysrow-pick" onClick={() => pick(s.id)} tabIndex={-1}>
                  <span className="num">{String(i + 1).padStart(2, '0')}</span>
                  <span className="name">{systemName(s)}</span>
                  <SystemLamp system={s} />
                </button>
              )}
              {editable && renaming !== s.id && (
                <span className="sysrow-ops">
                  {rack.move && (
                    <>
                      <button className="sysop" onClick={() => later(rack.move(s.id, -1))} disabled={i === 0} tabIndex={-1} title="Earlier">↑</button>
                      <button className="sysop" onClick={() => later(rack.move(s.id, 1))} disabled={i === systems.length - 1} tabIndex={-1} title="Later">↓</button>
                    </>
                  )}
                  <button className="sysop" onClick={() => setRenaming(s.id)} tabIndex={-1} title="Rename">✎</button>
                  {(systems.length > 1 || rack.server) && (
                    <button className={`sysop${confirm === s.id ? ' confirm' : ''}`} onClick={() => remove(s.id)} tabIndex={-1} title="Remove this system and its document">
                      {confirm === s.id ? 'Press again' : '✕'}
                    </button>
                  )}
                </span>
              )}
            </li>
          ))}
          {editable && (
            <li className="sysrow add">
              <button className="sysrow-pick" onClick={add} tabIndex={-1}>
                <span className="num">+</span>
                <span className="name">New system</span>
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

// a system's alarm lamp: the worst state among its stations
export function SystemLamp({ system, className = 'small' }) {
  const list = useStations(system.manager);
  const state = useWorstState(list);
  return <i className={`lamp ${className} ${state}`} title={state} />;
}
