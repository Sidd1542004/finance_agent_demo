import { useEffect, useId, useRef, useState } from 'react';
import markLight from '../assets/profitis-mark-light.png';
import { hasRole, ROLE_LABEL } from '../format.js';
import { SimpleNav, initials, roleLabel } from './dashboard.js';
import { searchEntries, matchEntries, slashFocuses } from './shell.js';
import { AskButton } from './AskPanel.jsx';

// Simple mode's frame, on every Simple screen: the navy sidebar (the logo, "Finance
// agent" with this person's screens and their counts, Collapse) and the top bar (search
// screens and actions with the / key, the AI pill, Ask the agent, + Add an invoice, and
// the profile menu: name, roles, and for administrators the Simple / Full switch, Load
// demo month and Reset). On phones the sidebar is a menu the top bar's button opens.

const COLLAPSED_KEY = 'foa:sidebar';
const readCollapsed = () => {
  try {
    return globalThis.localStorage?.getItem(COLLAPSED_KEY) === 'collapsed';
  } catch {
    return false;
  }
};

// Phones and small tablets (the CSS's 900px): the sidebar is a menu, never collapsed.
const PHONE = '(max-width: 900px)';
function usePhone() {
  const [phone, setPhone] = useState(() => Boolean(globalThis.matchMedia?.(PHONE).matches));
  useEffect(() => {
    const m = globalThis.matchMedia?.(PHONE);
    if (!m) return undefined;
    const on = () => setPhone(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return phone;
}

export default function Shell({ user, health, summary, badges, active, onNav, onGo, onOpenInvoice, onError, admin, onSignOut, busy, banners, children }) {
  const [collapsedPref, setCollapsed] = useState(readCollapsed);
  const phone = usePhone();
  const collapsed = collapsedPref && !phone;
  const [drawer, setDrawer] = useState(false); // phones: the sidebar as a menu
  const [askOpen, setAskOpen] = useState(false);
  const menuButton = useRef(null);
  const sidebar = useRef(null);

  const toggleCollapsed = () => {
    setCollapsed((c) => {
      try {
        globalThis.localStorage?.setItem(COLLAPSED_KEY, c ? 'open' : 'collapsed');
      } catch {
        /* a convenience only */
      }
      return !c;
    });
  };

  // The phone menu: Escape closes it and gives the focus back to its button.
  useEffect(() => {
    if (!drawer) return undefined;
    sidebar.current?.querySelector('.cc-nav-item')?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setDrawer(false);
        menuButton.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);

  const pick = (item) => {
    setDrawer(false);
    onNav(item);
  };
  const go = (target) => {
    setDrawer(false);
    if (target.ask) setAskOpen(true);
    else onGo(target);
  };

  const ai = health?.reader?.mode === 'groq';
  const fallback = summary?.readerFallback?.invoicesWaiting || 0;

  return (
    <div className={`shell${collapsed ? ' shell-collapsed' : ''}${drawer ? ' shell-drawer-open' : ''}`} data-busy={busy || undefined}>
      <a className="skip-link" href="#simple-main">
        Skip to the content
      </a>
      <aside id="shell-sidebar" className="shell-side" ref={sidebar} aria-label="Sidebar">
        <div className="shell-brand">
          <img src={markLight} alt="" width="32" height="32" />
          <span className={collapsed ? 'sr-only' : 'shell-brand-text'}>
            <strong>Profitis</strong>
            <small>Finance Operations Agent</small>
          </span>
        </div>
        <SimpleNav user={user} active={active} onPick={pick} badges={badges} collapsed={collapsed} />
        <button
          type="button"
          className="shell-collapse"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          aria-controls="shell-sidebar"
          title={collapsed ? 'Expand' : 'Collapse'}
        >
          <span aria-hidden="true">{collapsed ? '»' : '«'}</span>
          <span className={collapsed ? 'sr-only' : ''}>{collapsed ? 'Expand' : 'Collapse'}</span>
        </button>
      </aside>
      {drawer && <button type="button" className="shell-scrim" aria-label="Close the menu" onClick={() => setDrawer(false)} />}

      <div className="shell-body">
        <header className="shell-top">
          <button
            type="button"
            ref={menuButton}
            className="shell-menu-btn"
            aria-label={drawer ? 'Close the menu' : 'Open the menu'}
            aria-expanded={drawer}
            aria-controls="shell-sidebar"
            onClick={() => setDrawer((v) => !v)}
          >
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
          </button>
          <Search entries={searchEntries(user, { fullAllowed: admin.fullAllowed })} onChoose={go} />
          <div className="shell-top-right">
            {health && (
              <span className={`ai-pill${ai ? ' ai-pill-on' : ''}`} title={ai ? `AI reader: ${health.reader.model}` : 'No Groq key is set: the rules reader reads invoices.'}>
                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false" fill="currentColor">
                  <path d="M12 2l1.8 5.6L19.5 9l-5.7 1.6L12 16l-1.8-5.4L4.5 9l5.7-1.4z" />
                </svg>
                {ai ? (
                  <>
                    AI on<span className="ai-pill-model">: {health.reader.model}</span>
                  </>
                ) : (
                  'AI off'
                )}
              </span>
            )}
            {fallback > 0 && (
              <span className="ai-pill ai-pill-warn" title={`Last at ${summary.readerFallback.lastAt} (${summary.readerFallback.lastCode})`}>
                AI reader unavailable: {fallback} invoice{fallback === 1 ? '' : 's'} read by the rules reader
              </span>
            )}
            <AskButton onError={onError} openInvoice={onOpenInvoice} open={askOpen} onOpenChange={setAskOpen} />
            {hasRole(user, 'reviewer') && (
              <button type="button" className="shell-plus" aria-label="Add an invoice" title="Add an invoice" onClick={() => go({ screen: 'add' })}>
                <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            )}
            <Profile user={user} admin={admin} busy={busy} onSignOut={onSignOut} />
          </div>
        </header>
        {banners}
        {children}
      </div>
    </div>
  );
}

/** "Search screens and actions": a combobox over what this person may open; / focuses it. */
function Search({ entries, onChoose }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const input = useRef(null);
  const id = useId();
  const matches = matchEntries(entries, q);
  const shown = open && matches.length > 0;

  useEffect(() => {
    const onKey = (e) => {
      if (!slashFocuses(e)) return;
      e.preventDefault();
      input.current?.focus();
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const choose = (e) => {
    setQ('');
    setOpen(false);
    input.current?.blur();
    onChoose(e.target);
  };
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setAt((i) => Math.min(matches.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setAt((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      if (shown && matches[at]) {
        e.preventDefault();
        choose(matches[at]);
      }
    } else if (e.key === 'Escape') {
      if (open) e.stopPropagation();
      setOpen(false);
      setQ('');
    }
  };

  return (
    <div className="shell-search">
      <svg
        className="shell-search-icon"
        viewBox="0 0 24 24"
        width="18"
        height="18"
        aria-hidden="true"
        focusable="false"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-3.5-3.5" />
      </svg>
      <input
        ref={input}
        type="search"
        role="combobox"
        aria-label="Search screens and actions"
        aria-expanded={shown}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={shown && matches[at] ? `${id}-${matches[at].id}` : undefined}
        placeholder="Search screens and actions"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setAt(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      <kbd className="shell-search-key" aria-hidden="true">
        /
      </kbd>
      <ul id={`${id}-list`} role="listbox" aria-label="Screens and actions" className="shell-search-list" hidden={!shown}>
        {matches.map((m, i) => (
          <li
            key={m.id}
            id={`${id}-${m.id}`}
            role="option"
            aria-selected={i === at}
            className="shell-search-option"
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setAt(i)}
            onClick={() => choose(m)}
          >
            <span>{m.label}</span>
            <span className="shell-search-kind">{m.kind}</span>
          </li>
        ))}
      </ul>
      {open && q && !matches.length && (
        <p className="shell-search-none" role="status">
          Nothing matches “{q}”.
        </p>
      )}
    </div>
  );
}

/** The profile menu: name and roles, the administrator's controls, Sign out. */
function Profile({ user, admin, busy, onSignOut }) {
  const [open, setOpen] = useState(false);
  const button = useRef(null);
  const panel = useRef(null);
  const id = useId();
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onDown = (e) => {
      if (!panel.current?.contains(e.target) && !button.current?.contains(e.target)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);
  const roles = (user.roles || []).map((r) => ROLE_LABEL[r] || r).join(', ') || 'No role yet';
  return (
    <div className="profile">
      <button
        type="button"
        ref={button}
        className="profile-btn"
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        aria-label={`${user.name}, ${roleLabel(user)}: account menu`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="whoami-avatar" aria-hidden="true">
          {initials(user.name)}
        </span>
        <span className="profile-text" aria-hidden="true">
          <span className="profile-name">{user.name}</span>
          <span className="profile-roles">{roles}</span>
        </span>
        <svg
          className="profile-chevron"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          aria-hidden="true"
          focusable="false"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      <div id={`${id}-panel`} ref={panel} className="profile-panel" hidden={!open}>
        <p className="profile-who">
          <strong>{user.name}</strong>
          <span>{user.email}</span>
          <span>{roles}</span>
        </p>
        {admin.fullAllowed && (
          <span className="view-switch" role="group" aria-label="View">
            <button type="button" className="profile-item" aria-pressed={admin.view === 'simple'} onClick={() => admin.chooseView('simple')}>
              Simple
            </button>
            <button type="button" className="profile-item" aria-pressed={admin.view === 'full'} onClick={() => admin.chooseView('full')}>
              Full view
            </button>
          </span>
        )}
        {admin.demoReset && (
          <div className="profile-group" role="group" aria-label="Demo data">
            <button type="button" className="profile-item" onClick={admin.loadDemo} disabled={Boolean(busy)}>
              {busy === 'demo' ? 'Loading…' : 'Load demo month'}
            </button>
            <button type="button" className="profile-item profile-item-danger" onClick={admin.reset} disabled={Boolean(busy)}>
              {busy === 'reset' ? 'Resetting…' : 'Reset'}
            </button>
          </div>
        )}
        <button type="button" className="profile-item profile-signout" onClick={onSignOut} disabled={Boolean(busy)}>
          Sign out
        </button>
      </div>
    </div>
  );
}
