import React, { type ComponentType, type ReactNode } from 'react';

export interface SelectFieldProps {
  id: string;
  label: string;
  value: string;
  options: { value: string; label: string; disabled?: boolean }[];
  onChange: (value: string) => void;
  children?: ReactNode;
}

export interface EntryFieldProps {
  id: string;
  label: string;
  hideLabel?: boolean;
  value: string;
  onChange: (value: string) => void;
  type?: 'text' | 'number' | 'time';
  rows?: number;
  min?: number;
  max?: number;
  maxLength?: number;
  placeholder?: string;
  spellCheck?: boolean;
}

export interface CheckFieldProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  className?: string;
  children: ReactNode;
}

export interface AutomationFieldControls {
  Select: ComponentType<SelectFieldProps>;
  Entry: ComponentType<EntryFieldProps>;
  Check: ComponentType<CheckFieldProps>;
  /** An on/off setting that takes effect as a mode (the Box section's wake): a switch, not a checkbox. */
  Switch: ComponentType<CheckFieldProps>;
  Settings: ComponentType<{ children: ReactNode }>;
}

// Lab's edit and creation forms keep their controls and layout.
export const nativeAutomationControls: AutomationFieldControls = {
  Select: ({ id, label, value, options, onChange, children }) => (
    <div className="npf-field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={e => onChange(e.target.value)}>
        {options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
      </select>
      {children}
    </div>
  ),
  Entry: ({ id, label, hideLabel, value, onChange, type, rows, ...props }) => {
    const input = { ...props, id, value, 'aria-label': hideLabel ? label : undefined };
    const field = rows
      ? <textarea {...input} rows={rows} onChange={e => onChange(e.target.value)} />
      : <input {...input} type={type} onChange={e => onChange(e.target.value)} />;
    return hideLabel ? field : (
      <div className={rows ? 'npf-field af-prompt' : type === 'number' ? 'npf-field npf-inline' : 'npf-field'}>
        <label htmlFor={id}>{label}</label>
        {field}
      </div>
    );
  },
  Check: ({ checked, onChange, className, children }) => (
    <label className={className ? `npf-check ${className}` : 'npf-check'}>
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} /> {children}
    </label>
  ),
  Switch: ({ checked, onChange, className, children }) => (
    <label className={className ? `npf-check ${className}` : 'npf-check'}>
      <input type="checkbox" role="switch" checked={checked} onChange={e => onChange(e.target.checked)} /> {children}
    </label>
  ),
  Settings: ({ children }) => (
    <details className="npf-advanced af-advanced">
      <summary>Run settings</summary>
      <div className="npf-advanced-body">{children}</div>
    </details>
  ),
};
