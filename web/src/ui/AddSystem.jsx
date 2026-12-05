import React, { useState } from 'react';
import { Key, Module } from './device.jsx';
import { PRESET_LIST } from '../config/presets.js';
import { pushSetup } from '../data/keys.js';
import { copy } from './clipboard.js';

// The overview's "Add system" tile (ADR-0012), for a display served by a MARS
// server: a name and a preset make a system on the server. A preset fed by
// push also makes its key, whose station is the system's id, so the host only
// needs the two lines shown here; it shows up on the overview the moment it
// pushes. On an empty server it also offers this browser's old layouts.

const PRESET_DEFAULT = PRESET_LIST[0].id;

// onStart: called as a system is being made, so the tile stays up for its key
export function AddSystem({ rack, style, imports = [], onStart, onAdded, onClose }) {
  const [name, setName] = useState('');
  const [preset, setPreset] = useState(PRESET_DEFAULT);
  const [problem, setProblem] = useState(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(null); // { id, name, token } until Done
  const [copied, setCopied] = useState(null);
  const chosen = PRESET_LIST.find((p) => p.id === preset);

  async function add() {
    if (!name.trim()) return setProblem('name the system');
    onStart?.();
    setBusy(true);
    setProblem(null);
    try {
      const { id, token } = await rack.add(name, preset, chosen.feed);
      if (token) setMade({ id, name: name.trim(), token });
      else onAdded?.(id);
      setName('');
    } catch (e) {
      setProblem(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function importAll() {
    setBusy(true);
    setProblem(null);
    try {
      await rack.importLocal(imports);
    } catch (e) {
      setProblem(e.message);
    } finally {
      setBusy(false);
    }
  }

  if (made) {
    const setup = pushSetup(location.origin, made.token);
    const env = setup.probe;
    return (
      <Module name={`${made.name} · key`} meta="shown once" className="panel systile-add" style={style}>
        <div className="add-body">
          <span className="engraved">Copy the key now · it is never shown again · the tile lights once the host pushes</span>
          <input className="field plain kp-token" readOnly value={made.token} onFocus={(e) => e.target.select()} onKeyDown={(e) => e.stopPropagation()} />
          <span className="cap">On the host · agent/.env in a checkout of MARS</span>
          <pre className="kp-setup">{env}</pre>
          <span className="cap">then</span>
          <pre className="kp-setup">docker compose -f agent/compose.yaml up -d</pre>
          <div className="keyrow">
            <Key k="⧉" onClick={async () => (await copy(env)) && setCopied('env')} className="add-copy">
              {copied === 'env' ? 'Copied' : 'Copy .env'}
            </Key>
            <Key
              k="✓"
              onClick={() => {
                const id = made.id;
                setMade(null);
                setCopied(null);
                onAdded?.(id);
              }}
              className="add-done"
            >
              Done
            </Key>
          </div>
        </div>
      </Module>
    );
  }

  return (
    <Module name="Add system" meta="a device or stack" className="panel systile-add" style={style}>
      <div className="add-body">
        <label className="st-field add-name">
          <span className="cap">Name</span>
          <input
            className="field"
            name="system-name"
            value={name}
            maxLength={24}
            placeholder="Paperless"
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') add();
              if (e.key === 'Escape') onClose?.();
            }}
          />
        </label>
        <div className="stations add-presets">
          {PRESET_LIST.map((p) => (
            <button key={p.id} className={`station-pick${preset === p.id ? ' on' : ''}`} data-preset={p.id} tabIndex={-1} onClick={() => setPreset(p.id)}>
              <span>{p.name}</span>
            </button>
          ))}
        </div>
        <span className="engraved add-hint">
          {chosen.description}
          {chosen.feed === 'push' ? ' · makes its push key' : ''}
        </span>
        {problem && <span className="entry-error">{problem}</span>}
        <div className="keyrow">
          <Key k="+" onClick={busy ? undefined : add} disabled={busy} className="add-make">
            Add system
          </Key>
          {imports.length > 0 && (
            <Key k="⤒" onClick={busy ? undefined : importAll} disabled={busy} className="add-import">
              Import this display’s {imports.length === 1 ? 'layout' : `${imports.length} layouts`}
            </Key>
          )}
          {onClose && (
            <Key k="✕" onClick={onClose}>
              Close
            </Key>
          )}
        </div>
      </div>
    </Module>
  );
}
