// Settings › Appearance, redesigned: the theme as
// three cards (Dark, Light, Match my computer) and the theme of the day.
// What only Lab shows (its backdrop, terminal font and sidebar) is in Lab.
import React from 'react';
import { useLocation } from 'react-router-dom';
import { Link as LpLink } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { FLAGS, useFlag } from '../../../flags';
import type { ThemePaletteChoice } from '../../../theme/schema';
import { useDailyTheme } from '../../../theme/daily/useDailyTheme';
import { sectionHref } from './sections';
import { ChoiceCards, SettingsCard, SettingsGroup, SwitchRow, Tag, type Choice } from './ui';
import { useThemeCommit } from './useThemeCommit';

/** A small picture of a palette: window, sidebar and a card with lines, as the mock draws it. */
function Thumb({ window: w, card, line, accent, split }: { window: string; card: string; line: string; accent: string; split?: boolean }) {
  return (
    <span className="sr-thumb" aria-hidden="true" style={{ background: split ? 'linear-gradient(90deg, #101114 50%, #eceff2 50%)' : w }}>
      <span className="sr-thumb-side" style={{ background: split ? '#3a3d44' : w }} />
      <span className="sr-thumb-card" style={{ background: card }}>
        <span className="sr-thumb-line" style={{ background: line, width: '70%' }} />
        <span className="sr-thumb-line" style={{ background: line, width: '45%' }} />
        <span className="sr-thumb-line" style={{ background: accent, width: '30%', marginTop: 'auto' }} />
      </span>
    </span>
  );
}

const PALETTES: Choice<ThemePaletteChoice>[] = [
  { value: 'dark', title: 'Dark', description: 'Light text on a dark page.',
    thumb: <Thumb window="#101114" card="#181a1f" line="#2d3239" accent="#425eff" /> },
  { value: 'light', title: 'Light', description: 'Dark text on a light page.',
    thumb: <Thumb window="#eceff2" card="#ffffff" line="#d8dde3" accent="#3144d9" /> },
  { value: 'system', title: 'Match my computer', description: 'Switches with your computer\'s light or dark setting.',
    tag: <Tag>New</Tag>,
    thumb: <Thumb window="" card="#7d828a" line="#a9afb4" accent="#7084ff" split /> },
];

export function AppearancePanel() {
  const { theme, saving, error, commit } = useThemeCommit();
  const lightModeEnabled = useFlag(FLAGS.lightMode, false);
  const dailyThemeEnabled = useFlag(FLAGS.dailyTheme, false);
  const today = useDailyTheme(dailyThemeEnabled, theme.dailyTheme === true);
  const palette: ThemePaletteChoice = theme.palette ?? 'dark';
  const location = useLocation();
  return (
    <>
      {/* Cleared by the next save. */}
      {error && <p className="sr-error" role="alert">{error}</p>}
      {lightModeEnabled && (
        <SettingsGroup title="Theme">
          {/* Sent explicitly for dark too, so the server's merge cannot keep a stored light. */}
          <ChoiceCards label="Theme" value={palette} choices={PALETTES} isDisabled={saving}
            onChange={next => void commit({ ...theme, palette: next })} />
        </SettingsGroup>
      )}
      {dailyThemeEnabled && (
        <SettingsGroup>
          <SettingsCard>
            <SwitchRow
              title="Theme of the day"
              lead={<Icon name="sparkles" size="medium" />}
              isSelected={theme.dailyTheme === true}
              isDisabled={saving}
              onChange={on => void commit({ ...theme, dailyTheme: on })}
              meta={theme.dailyTheme === true && today.status !== 'loading'
                ? (today.theme
                  ? <span data-testid="daily-theme-today">Today: <strong>{today.theme.meta.title}</strong>. {today.theme.meta.blurb}{' '}
                    {today.theme.meta.sources.map((src, i) => (
                      <React.Fragment key={src.url}>{i > 0 && ', '}<a href={src.url} target="_blank" rel="noopener noreferrer">{src.label}</a></React.Fragment>
                    ))}</span>
                  : 'No theme today, so you get the usual look.')
                : 'A new look most days, inspired by the season, Oakland\'s weather and what happened on this date.'}
            />
          </SettingsCard>
        </SettingsGroup>
      )}
      <p className="sr-callout">
        <Icon name="flask" size="medium" aria-hidden="true" />
        <span>The starfield, background colour, terminal font and Lab's sidebar only show in Lab, so they are in <LpLink href={sectionHref(location.search, 'lab')}>Lab</LpLink>.</span>
      </p>
    </>
  );
}
