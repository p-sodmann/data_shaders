import React, { createContext, useContext, useEffect, useRef, useState } from 'react';

// The physical parts every screen is made of: a module (engraved header plus
// whatever sits below it) and a screen (bezel and glass, registered with the
// shared WebGL engine while mounted). Also the keys of the key row, which the
// service panel uses too.

export const EngineContext = createContext(null);

// A wheel event in lines of text: pixel deltas (trackpads, most mice) count 40 px
// a line, so a trackpad scrolls smoothly in fractions of a line.
export function wheelLines(e, pageHeight = 400) {
  const d = e.deltaY;
  if (e.deltaMode === 1) return d;
  if (e.deltaMode === 2) return d * Math.max(1, pageHeight / 40);
  return d / 40;
}

export function Screen({ inst, children }) {
  const engine = useContext(EngineContext);
  const ref = useRef(null);
  useEffect(() => (engine ? engine.add(ref.current, inst) : undefined), [engine, inst]);
  // the mouse wheel scrolls instruments that offer it (inst.scroll(lines), + = down)
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof inst?.scroll !== 'function') return undefined;
    const onWheel = (e) => {
      const lines = wheelLines(e, el.clientHeight);
      if (!lines) return;
      e.preventDefault(); // the instrument scrolls, not the page
      inst.scroll(lines);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.classList.add('scrolls');
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.classList.remove('scrolls');
    };
  }, [inst]);
  return (
    <div className="bezel">
      <div className="glass" ref={ref}>
        {children}
      </div>
    </div>
  );
}

// `help` ({ shows, read: [lines] }, instruments/help.js) adds a ? key to the
// header that lays an instruction card over the screen. The screen stays
// mounted under the card, so the instrument keeps its state and history.
export function Module({ num, name, meta, help, className = '', style, children, ...rest }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const toggle = (e) => {
    e.stopPropagation(); // not a click on the module (the editor selects it)
    setOpen((o) => !o);
  };
  return (
    <section className={`mod ${className}`} style={style} {...rest}>
      <header className="mod-head">
        {num && <span className="num">{num}</span>}
        <span className="name">{name}</span>
        {meta && <span className="meta">{meta}</span>}
        {help && (
          <button className={`mod-help${open ? ' on' : ''}`} onClick={toggle} tabIndex={-1} aria-label={`How to read ${name}`} aria-expanded={open}>
            ?
          </button>
        )}
      </header>
      {help ? (
        <div className="mod-body">
          {children}
          {open && <HelpCard help={help} onClose={toggle} />}
        </div>
      ) : (
        children
      )}
    </section>
  );
}

// The instruction card: a printed plate over the screen. A click anywhere on it closes it.
function HelpCard({ help, onClose }) {
  return (
    <div className="help-card" onClick={onClose} role="note">
      <span className="help-cap">What it shows</span>
      <p>{help.shows}</p>
      {help.read?.length > 0 && (
        <>
          <span className="help-cap">How to read it</span>
          <ul>
            {help.read.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

// A key: a cap with its letter and an engraved label. `active` makes it a
// latching key (pressed in, lamp lit when true). Other props (pointer
// handlers for a long press) go to the button.
export function Key({ k, children, onClick, accent, active, disabled, className = '', ...rest }) {
  const cls = ['key', accent && 'accent', active !== undefined && 'latch', active && 'on', disabled && 'off', className].filter(Boolean).join(' ');
  return (
    <button className={cls} onClick={disabled ? undefined : onClick} tabIndex={-1} {...rest}>
      <kbd>{k}</kbd>
      {children != null && <span>{children}</span>}
    </button>
  );
}
