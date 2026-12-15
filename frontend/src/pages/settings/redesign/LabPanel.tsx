// Settings › Lab, redesigned: what only Lab shows,
// moved out of Appearance. Its backdrop (the starfield or a solid colour, and
// the turkeys), the font its terminals are set in, and its sidebar. Saves go
// through the same theme as today's AppearanceSection, with the same rules.
// Start in Lab, above them, is a preference of its own (StartInLabSection's).
import React, { useEffect, useState } from 'react';
import { Button, Input, TextField, ToggleButton, ToggleButtonGroup } from '@launchpad-ui/components';
import { FLAGS, useFlag } from '../../../flags';
import { useAuth } from '../../../contexts/AuthContext';
import { START_IN_LAB_META, START_IN_LAB_TITLE } from '../startInLab';
import { themePalette } from '../../../theme/apply';
import { BASE_BACKGROUND_COLORS, DEFAULT_THEME, normalizeHexColor, type TerminalFont, type ThemeSettings } from '../../../theme/schema';
import { terminalFontFamily } from '../../../components/terminalFont';
import { PRESETS, RESET_THEME, SAVE_DEBOUNCE_MS, TERMINAL_FONTS, sameTheme } from '../AppearanceSection';
import { ChoiceCards, SettingsCard, SettingsGroup, SwitchRow, type Choice } from './ui';
import { useThemeCommit } from './useThemeCommit';

const FONT_SAMPLE = <>$ git log --oneline <i>fell back to the cache</i></>;

export function LabPanel() {
  const { theme, saved, preview, saving, error, commit, pending, cancelPending } = useThemeCommit();
  const { user, updatePreferences } = useAuth();
  const [startBusy, setStartBusy] = useState(false);
  const [startError, setStartError] = useState('');
  const saveStart = async (next: boolean) => {
    setStartBusy(true); setStartError('');
    try { await updatePreferences({ startInLab: next }); } catch { setStartError('Could not save that.'); } finally { setStartBusy(false); }
  };
  const turkeysEnabled = useFlag(FLAGS.thanksgivingTurkeys, false);
  const palette = themePalette(theme);
  const mode = theme.background.mode;
  // The colour Solid colour returns to after a spell on the starfield (as in AppearanceSection).
  const [solidColor, setSolidColor] = useState<string | null>(saved.background.mode === 'solid' ? saved.background.color : null);
  useEffect(() => { if (theme.background.mode === 'solid') setSolidColor(theme.background.color); }, [theme]);
  const returnColor = solidColor ?? BASE_BACKGROUND_COLORS[palette];
  const shownColor = theme.background.mode === 'solid' ? theme.background.color : returnColor;
  const [hexDraft, setHexDraft] = useState<string | null>(null);

  // Leaving the section ends a preview that was never saved.
  useEffect(() => () => { cancelPending(); preview(null); }, [preview, cancelPending]);

  const solid = (color: string): ThemeSettings => ({ ...theme, background: { mode: 'solid', color } });
  function pickColor(color: string, immediate: boolean) {
    setHexDraft(null);
    const next = solid(color);
    if (immediate) { void commit(next); return; }
    cancelPending();
    preview(next);
    pending.current = setTimeout(() => { pending.current = null; void commit(next); }, SAVE_DEBOUNCE_MS);
  }
  function commitHex() {
    const color = hexDraft === null ? null : normalizeHexColor(hexDraft);
    setHexDraft(null);
    if (color && color !== shownColor) pickColor(color, true);
  }

  const backdrops: Choice<'hyperspace' | 'solid'>[] = [
    { value: 'hyperspace', title: 'Hyperspace starfield',
      description: palette === 'light' ? 'Speeds up with agent activity. Dark theme only: light shows a plain backdrop.' : 'Speeds up with agent activity.',
      thumb: <span className="sr-thumb sr-thumb-stars" aria-hidden="true" /> },
    { value: 'solid', title: 'Solid colour', description: 'Tints the translucent sidebar and terminals.',
      thumb: <span className="sr-thumb" aria-hidden="true" style={{ background: shownColor }} /> },
  ];
  const fonts: Choice<TerminalFont>[] = TERMINAL_FONTS.map(f => ({
    value: f.value, title: f.name, description: f.meta,
    extra: <span className="sr-font-sample" aria-hidden="true" style={{ fontFamily: terminalFontFamily('var(--font-mono)', f.value) }}>{FONT_SAMPLE}</span>,
  }));

  return (
    <>
      {/* Cleared by the next save. */}
      {error && <p className="sr-error" role="alert">{error}</p>}
      {/* The server leaves startInLab out while start-in-lab-enabled is off for this person. */}
      {typeof user?.startInLab === 'boolean' && (
        <SettingsGroup title="Where termag opens" id="start-in-lab">
          {startError && <p className="sr-error" role="alert">{startError}</p>}
          <SettingsCard>
            <SwitchRow title={START_IN_LAB_TITLE} meta={START_IN_LAB_META} isSelected={user.startInLab} isDisabled={startBusy} onChange={v => void saveStart(v)} />
          </SettingsCard>
        </SettingsGroup>
      )}
      <SettingsGroup title="Backdrop" note="What sits behind Lab's workspace. Your browser's reduced-motion setting freezes the starfield.">
        <ChoiceCards label="Backdrop" value={mode} choices={backdrops} isDisabled={saving}
          onChange={next => void commit(next === 'solid' ? solid(returnColor) : { ...theme, background: { mode: 'hyperspace' } })} />
        {mode === 'solid' && (
          <div className="sr-colors">
            <ToggleButtonGroup aria-label="Preset colours" selectionMode="single" className="sr-swatches"
              selectedKeys={new Set(PRESETS[palette].some(p => p.color === shownColor) ? [shownColor] : [])}
              onSelectionChange={keys => { const c = [...keys][0]; if (typeof c === 'string') pickColor(c, true); }}>
              {PRESETS[palette].map(p => (
                <ToggleButton key={p.color} id={p.color} className="sr-swatch" aria-label={`${p.name} ${p.color}`} style={{ background: p.color }}>{''}</ToggleButton>
              ))}
            </ToggleButtonGroup>
            {/* The native colour input stays: LaunchPad has no colour picker. */}
            <input type="color" className="sr-color-input" value={shownColor} aria-label="Background colour" onChange={e => pickColor(e.target.value, false)} />
            <TextField aria-label="Background colour as hex" value={hexDraft ?? shownColor} onChange={setHexDraft} className="sr-hex">
              <Input spellCheck={false} maxLength={7} onBlur={commitHex}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitHex(); } }} />
            </TextField>
          </div>
        )}
        {mode === 'hyperspace' && turkeysEnabled && (
          <SettingsCard>
            <SwitchRow title="Thanksgiving turkeys" meta="Swaps the starfield's stars for little turkeys, flying faster as your agents work."
              isSelected={theme.starfieldTurkeys === true} isDisabled={saving}
              onChange={on => void commit({ ...theme, starfieldTurkeys: on })} />
          </SettingsCard>
        )}
      </SettingsGroup>
      <SettingsGroup title="Terminal font" note="Code blocks and the file viewer stay in JetBrains Mono.">
        {/* Sent explicitly for Maple Mono too, so the server's merge cannot keep a stored JetBrains Mono. */}
        <ChoiceCards label="Terminal font" value={theme.terminalFont ?? 'maple'} choices={fonts} isDisabled={saving}
          onChange={next => void commit({ ...theme, terminalFont: next })} />
      </SettingsGroup>
      <SettingsGroup title="Lab sidebar">
        <SettingsCard>
          <SwitchRow title="Show activity" meta="Today's working-time thermometer (agents and you) and the warp-speed readout."
            isSelected={theme.sidebarActivity} isDisabled={saving} onChange={on => void commit({ ...theme, sidebarActivity: on })} />
          <SwitchRow title="Show MetaTerm" meta="A Claude on the orchestrator that can read your sessions on every box. Not for project work."
            isSelected={theme.sidebarMetaTerm} isDisabled={saving} onChange={on => void commit({ ...theme, sidebarMetaTerm: on })} />
          <SwitchRow title="Hide ask boxes from Projects" meta={<>Leaves out what <code>termag ask --new-box</code> makes. Boxes and search still list them.</>}
            isSelected={theme.sidebarHideAskBoxes} isDisabled={saving} onChange={on => void commit({ ...theme, sidebarHideAskBoxes: on })} />
          <SwitchRow title="Show ask sessions in the workspace" meta="They have no terminal pane in Lab; read and reply in the chat."
            isSelected={theme.sidebarAskChats} isDisabled={saving} onChange={on => void commit({ ...theme, sidebarAskChats: on })} />
        </SettingsCard>
      </SettingsGroup>
      {!sameTheme(saved, DEFAULT_THEME) && (
        <div>
          {/* Today's Reset: the palette and the theme of the day go back too (RESET_THEME). */}
          <Button variant="minimal" size="small" isDisabled={saving} onPress={() => void commit(RESET_THEME)}>Reset appearance and Lab to defaults</Button>
        </div>
      )}
    </>
  );
}
