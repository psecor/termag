// The redesigned Settings page's building blocks:
// a group (a small heading, an optional count and note), a card of rows, a row
// (a lead, a title, a meta line, actions), and cards to choose one of. The
// controls inside are LaunchPad's; these are only the layout around them.
import React from 'react';
import { Radio, RadioGroup, Switch } from '@launchpad-ui/components';

export function SettingsGroup({ title, count, note, children, id }: {
  title?: React.ReactNode;
  count?: number;
  note?: React.ReactNode;
  children: React.ReactNode;
  id?: string;
}) {
  return (
    <section className="sr-group" id={id} aria-label={typeof title === 'string' ? title : undefined}>
      {title && (
        <h3 className="sr-group-title">
          {title}
          {count !== undefined && <span className="sr-group-count">{count}</span>}
        </h3>
      )}
      {note && <p className="sr-group-note">{note}</p>}
      {children}
    </section>
  );
}

/** `stale`: its figures are the last answer's while the next one loads (dimmed, and busy for a screen reader). */
export function SettingsCard({ children, stale }: { children: React.ReactNode; stale?: boolean }) {
  return <div className="sr-card" data-stale={stale ? 'true' : undefined} aria-busy={stale || undefined}>{children}</div>;
}

export function SettingsRow({ lead, title, meta, actions, children }: {
  lead?: React.ReactNode;
  title: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  /** Anything under the row's text, such as a hint or a form. */
  children?: React.ReactNode;
}) {
  return (
    <div className="sr-row">
      {lead && <div className="sr-row-lead" aria-hidden="true">{lead}</div>}
      <div className="sr-row-text">
        <div className="sr-row-title">{title}</div>
        {meta && <div className="sr-row-meta">{meta}</div>}
        {children}
      </div>
      {actions && <div className="sr-row-actions">{actions}</div>}
    </div>
  );
}

/** A row whose action is one switch, labelled by the row's title. */
export function SwitchRow({ title, meta, isSelected, onChange, isDisabled, lead }: {
  title: string;
  meta?: React.ReactNode;
  isSelected: boolean;
  onChange: (on: boolean) => void;
  isDisabled?: boolean;
  lead?: React.ReactNode;
}) {
  return (
    <SettingsRow
      lead={lead}
      title={title}
      meta={meta}
      actions={<Switch aria-label={title} isSelected={isSelected} onChange={onChange} isDisabled={isDisabled} />}
    />
  );
}

export interface Choice<T extends string> {
  value: T;
  title: React.ReactNode;
  description: React.ReactNode;
  /** A small picture of the choice above its title. */
  thumb?: React.ReactNode;
  /** Shown beside the title, such as a New tag. */
  tag?: React.ReactNode;
  /** Under the description, such as a font sample. */
  extra?: React.ReactNode;
}

/**
 * One-of choices drawn as cards: LaunchPad's RadioGroup and Radio, so the keyboard and screen readers get a radio group.
 * LaunchPad's own radio circle ([data-lp-indicator]) sits beside the title (settingsShell.css).
 */
export function ChoiceCards<T extends string>({ label, value, choices, onChange, isDisabled }: {
  label: string;
  value: T;
  choices: Choice<T>[];
  onChange: (value: T) => void;
  isDisabled?: boolean;
}) {
  return (
    <RadioGroup aria-label={label} value={value} onChange={v => onChange(v as T)} isDisabled={isDisabled} className="sr-choices">
      {choices.map(c => (
        <Radio key={c.value} value={c.value} className="sr-choice">
          {() => (
            <>
              {c.thumb}
              <span className="sr-choice-title">
                {c.title}
                {c.tag}
              </span>
              <span className="sr-choice-desc">{c.description}</span>
              {c.extra}
            </>
          )}
        </Radio>
      ))}
    </RadioGroup>
  );
}

/** A small tag beside a title (New, This laptop). */
export function Tag({ children, tone = 'dim' }: { children: React.ReactNode; tone?: 'dim' | 'accent' | 'ok' | 'warn' | 'bad' }) {
  return <span className={`sr-tag sr-tag-${tone}`}>{children}</span>;
}
