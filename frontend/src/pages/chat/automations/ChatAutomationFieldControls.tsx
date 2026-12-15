import React, { createContext, useContext } from 'react';
import { parseTime } from '@internationalized/date';
import {
  Button, Checkbox, DateInput, DateSegment, Disclosure, DisclosurePanel, Input, Label, ListBox, ListBoxItem,
  Popover, Select, SelectValue, Switch, TextArea, TextField, TimeField, inputStyles,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import type { AutomationFieldControls } from '../../../components/AutomationFieldControls';
import { LP_THEME } from '../../../launchpad/theme';

export const AutomationEditorBusy = createContext(false);

export const chatAutomationControls: AutomationFieldControls = {
  Select: function EditorSelect({ id, label, value, options, onChange, children }) {
    const busy = useContext(AutomationEditorBusy);
    const items = options.map(option => ({ ...option, id: `option:${option.value}` }));
    return (
      <div className="chat-auto-edit-entry">
        <Select id={id} selectedKey={`option:${value}`} isDisabled={busy}
          disabledKeys={items.filter(option => option.disabled).map(option => option.id)}
          onSelectionChange={key => {
            const option = items.find(item => item.id === key);
            if (option) onChange(option.value);
          }}>
          <Label>{label}</Label>
          <Button className="chat-auto-edit-select"><SelectValue /><Icon name="chevron-down" size="medium" aria-hidden="true" /></Button>
          <Popover className={`${LP_THEME} chat-auto-edit-popover`} placement="bottom start">
            <ListBox items={items}>{option => <ListBoxItem id={option.id}>{option.label}</ListBoxItem>}</ListBox>
          </Popover>
        </Select>
        {children}
      </div>
    );
  },
  Entry: function EditorEntry({ id, label, hideLabel, value, onChange, type, rows, min, max, ...props }) {
    const busy = useContext(AutomationEditorBusy);
    if (type === 'time') {
      return (
        <TimeField id={id} value={value ? parseTime(value) : null} onChange={time => onChange(time?.toString().slice(0, 5) ?? '')}
          granularity="minute" isDisabled={busy}>
          <Label>{label}</Label>
          <DateInput className={inputStyles()}>{segment => <DateSegment segment={segment} />}</DateInput>
        </TimeField>
      );
    }
    return (
      <TextField id={id} value={value} onChange={onChange} type={type} aria-label={hideLabel ? label : undefined} isDisabled={busy}>
        {!hideLabel && <Label>{label}</Label>}
        {rows ? <TextArea {...props} rows={rows} /> :
          // NumberField commits typing on blur. Input keeps Save in sync while editing.
          <Input {...props} min={min} max={max} />}
      </TextField>
    );
  },
  Check: function EditorCheck({ checked, onChange, className, children }) {
    const busy = useContext(AutomationEditorBusy);
    return (
      <Checkbox isSelected={checked} onChange={onChange} className={className} isDisabled={busy}>
        <span>{children}</span>
      </Checkbox>
    );
  },
  Switch: function EditorSwitch({ checked, onChange, className, children }) {
    const busy = useContext(AutomationEditorBusy);
    return (
      <Switch isSelected={checked} onChange={onChange} className={className} isDisabled={busy}>
        <span>{children}</span>
      </Switch>
    );
  },
  Settings: function EditorSettings({ children }) {
    const busy = useContext(AutomationEditorBusy);
    return (
      <Disclosure isDisabled={busy}>
        <Button slot="trigger" variant="minimal" size="small" className="chat-auto-edit-settings">
          <Icon name="chevron-right" size="medium" aria-hidden="true" /> Run settings
        </Button>
        <DisclosurePanel><div className="chat-auto-edit-settings-panel">{children}</div></DisclosurePanel>
      </Disclosure>
    );
  },
};
