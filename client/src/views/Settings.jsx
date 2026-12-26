import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { when } from '../format.js';
import { useBusy } from '../shared.jsx';
import {
  toDisplay,
  fromDisplay,
  displayRange,
  formatValue,
  valueProblem,
  changedValues,
  isSwitch,
  isAmount,
  isRoles,
  toggleRole,
  settingsSections,
  splitHelp,
  policySummary,
  openSections,
  rememberOpenSection,
} from '../policyForm.js';

// Administrators: the agent's policy. A summary of what is set now, then the settings in
// cards ("Invoice checks", "Agent automations"), each collapsible (remembered in this
// browser), and a bar to save with a reason that appears once something has changed. The
// server sends the limits, checks every value again, saves only from the version shown
// here (someone else's save first is refused), and logs every change with the reason.
// None of these values approves anything, and none switches off a mandatory check.
export default function SettingsView({ onError, onNotice, onHealthChange }) {
  const [view, setView] = useState(null);
  const [draft, setDraft] = useState({});
  const [reason, setReason] = useState('');
  const [open, setOpen] = useState(() => openSections());
  const [busy, run] = useBusy(onError);

  const show = useCallback((v) => {
    setView(v);
    setDraft(Object.fromEntries(v.fields.map((f) => [f.key, f.value])));
    setReason('');
  }, []);
  const load = useCallback(() => api.policySettings().then(show), [show]);

  useEffect(() => {
    load().catch((err) => onError(err.message));
  }, [load, onError]);

  if (!view) return null;
  const settings = view.fields;
  const changes = changedValues(settings, draft);
  const changed = Object.keys(changes).length;
  const problems = settings.map((s) => valueProblem(s, draft[s.key])).filter(Boolean);
  const working = Boolean(busy);
  const canSave = !working && changed > 0 && !problems.length && reason.trim().length >= 3;
  const summary = policySummary(settings);
  const automations = summary.on.length + summary.off.length;

  const save = () =>
    run('policy-save', async () => {
      try {
        show(await api.savePolicySettings({ ...changes, expectedVersion: view.version, reason: reason.trim() }));
        onNotice?.('Settings saved. They apply to invoices processed from now on; invoices already processed keep their result until they are processed again.');
        onHealthChange?.();
      } catch (err) {
        // Someone else saved first: show their values, keep nothing of ours.
        if (/saved the settings first/.test(err.message)) await load();
        throw err;
      }
    });

  const field = (s) => <SettingField key={s.key} s={s} value={draft[s.key]} working={working} setDraft={setDraft} />;

  return (
    <div className="settings-page">
      <section className="panel policy settings-summary" aria-labelledby="settings-title">
        <h2 id="settings-title">Agent policy</h2>
        <p className="hint">
          The agent never approves, whatever these are set to, and they cannot switch off a mandatory check. Version {view.version}
          {view.updatedBy ? `, last changed by ${view.updatedBy.name}${view.updatedAt ? ` ${when(view.updatedAt)}` : ''}` : ''}.
        </p>
        <dl className="settings-facts">
          {automations > 0 && (
            <div>
              <dt>Agent automations</dt>
              <dd>
                {summary.on.length} of {automations} on
              </dd>
              <dd className="hint">{summary.off.length ? `Off: ${summary.off.join(', ')}` : 'All on'}</dd>
            </div>
          )}
          {summary.paymentLimit && (
            <div>
              <dt>Automatic payment limit</dt>
              <dd>{summary.paymentLimit}</dd>
            </div>
          )}
          {summary.match && (
            <div>
              <dt>Match score for approval review</dt>
              <dd>{summary.match}</dd>
            </div>
          )}
          {summary.confidence && (
            <div>
              <dt>Minimum reading confidence</dt>
              <dd>{summary.confidence}</dd>
            </div>
          )}
        </dl>
      </section>

      <div className="settings-grid">
        {settingsSections(settings).map((sec) => (
          <details
            key={sec.id}
            className="panel settings-card"
            data-section={sec.id}
            open={open[sec.id] !== false}
            onToggle={(e) => {
              const isOpen = e.currentTarget.open;
              if (isOpen !== (open[sec.id] !== false)) setOpen(rememberOpenSection(sec.id, isOpen));
            }}
          >
            <summary>
              <h3>{sec.title}</h3>
              <span className="hint">
                {sec.fields.length} setting{sec.fields.length === 1 ? '' : 's'}
              </span>
            </summary>
            {sec.id === 'automation' && (
              <Help
                id="policy-automation-intro"
                text="Each is recorded in the audit trail as done by “Agent” and shown on the invoice as “Done by the agent”. The agent never approves: an approver’s Approve stays the one step a person takes for a valid invoice. Bank-detail changes, supplier replies, bank lines it can’t match and anything a rule can’t decide stay with people."
              />
            )}
            {sec.fields.map(field)}
          </details>
        ))}
      </div>

      <section className="panel settings-history">
        <h2>Recent changes</h2>
        {view.history.length ? (
          <ul className="policy-history">
            {view.history.map((h, i) => (
              <li key={`${h.at}-${i}`}>
                <strong>
                  {h.from} to {h.to}
                </strong>{' '}
                by {h.actor}, {when(h.at)}: {h.detail}. <span className="hint">Reason: {h.reason}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="hint">No changes yet: the values are the defaults from server/.env.</p>
        )}
      </section>

      {changed > 0 && (
        <div className="settings-savebar" role="region" aria-label="Save the changes">
          <p className="settings-savebar-count">
            {changed} change{changed === 1 ? '' : 's'} not saved
          </p>
          <div className="settings-savebar-reason">
            <label className="field-label" htmlFor="policy-reason">
              Reason for the change (required, kept in the audit log)
            </label>
            <input id="policy-reason" type="text" value={reason} maxLength={500} disabled={working} onChange={(e) => setReason(e.target.value)} />
          </div>
          <div className="decision-actions">
            <button className="btn btn-primary" disabled={!canSave} onClick={save}>
              {busy === 'policy-save' ? 'Saving…' : 'Save'}
            </button>
            <button className="btn btn-outline" disabled={working} onClick={() => show(view)}>
              Undo changes
            </button>
          </div>
          {problems.length > 0 && (
            <p className="form-hint settings-savebar-problems" role="alert">
              {problems.join(' ')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// One line of help, and the rest (with the allowed range and default) under "More".
function Help({ id, text, extra = '' }) {
  const { short, more } = splitHelp(text);
  const rest = [more, extra].filter(Boolean).join(' ');
  return (
    <div className="policy-help" id={id}>
      <p className="hint">{short}</p>
      {rest && (
        <details className="policy-more">
          <summary>More</summary>
          <p className="hint">{rest}</p>
        </details>
      )}
    </div>
  );
}

function SettingField({ s, value, working, setDraft }) {
  const id = `policy-${s.key}`;
  const moved = JSON.stringify(value) !== JSON.stringify(s.value);
  const shown = (
    <output htmlFor={isRoles(s) ? undefined : id} className={`policy-value${moved ? ' policy-moved' : ''}`}>
      {formatValue(s, value)}
    </output>
  );
  const set = (v) => setDraft((d) => ({ ...d, [s.key]: typeof v === 'function' ? v(d[s.key]) : v }));
  const range = `Allowed: ${formatValue(s, s.min)} to ${formatValue(s, s.max)}.`;
  const byDefault = `Default: ${formatValue(s, s.default)}.`;

  if (isSwitch(s))
    return (
      <div className="policy-row">
        <div className="policy-head">
          <label className="field-label" htmlFor={id}>
            <input id={id} type="checkbox" checked={Boolean(value)} disabled={working} aria-describedby={`${id}-help`} onChange={(e) => set(e.target.checked)} /> {s.label}
          </label>
          {shown}
        </div>
        <Help id={`${id}-help`} text={s.help} extra={byDefault} />
      </div>
    );
  if (isRoles(s))
    return (
      <fieldset className="policy-row" aria-describedby={`${id}-help`}>
        <div className="policy-head">
          <legend className="field-label">{s.label}</legend>
          {shown}
        </div>
        {(s.options || []).map((role) => (
          <label key={role} className="policy-role">
            <input type="checkbox" checked={(value || []).includes(role)} disabled={working} onChange={(e) => set((v) => toggleRole(s, v, role, e.target.checked))} /> {role}
          </label>
        ))}
        <Help id={`${id}-help`} text={s.help} extra={byDefault} />
      </fieldset>
    );
  if (isAmount(s))
    return (
      <div className="policy-row">
        <div className="policy-head">
          <label className="field-label" htmlFor={id}>
            {s.label} ({s.unit || 'AUD'})
          </label>
          {shown}
        </div>
        <input
          id={id}
          type="number"
          min={s.min}
          max={s.max}
          step={s.step}
          value={value ?? ''}
          disabled={working}
          aria-describedby={`${id}-help`}
          onChange={(e) => set(e.target.value === '' ? null : Number(e.target.value))}
        />
        <Help id={`${id}-help`} text={s.help} extra={`${range} ${byDefault}`} />
      </div>
    );
  const r = displayRange(s);
  return (
    <div className="policy-row">
      <div className="policy-head">
        <label className="field-label" htmlFor={id}>
          {s.label}
        </label>
        {shown}
      </div>
      <input
        id={id}
        type="range"
        min={r.min}
        max={r.max}
        step={r.step}
        value={toDisplay(s, value)}
        disabled={working}
        aria-describedby={`${id}-help`}
        onChange={(e) => set(fromDisplay(s, e.target.value))}
      />
      <div className="policy-scale" aria-hidden="true">
        <span>{formatValue(s, s.min)}</span>
        <span>{formatValue(s, s.max)}</span>
      </div>
      <Help id={`${id}-help`} text={s.help} extra={`${range} ${byDefault}`} />
    </div>
  );
}
