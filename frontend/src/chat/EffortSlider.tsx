// Effort in the composers' model menu:
// LaunchPad's Slider over Claude Code's five levels, Low to Max, and a Default
// chip beside it, since Default (no --effort) is not a point on that scale.
// While Default, the slider rests mid-track, hollow and unfilled; moving it or
// tapping the track picks a level. termag's first LaunchPad component: its
// stylesheet is cut down to the Slider's rules at build time
// (src/launchpad/launchpadCss.ts), and its colours are termag's (.chat-effort
// in pages/chat/chat.css).
import React, { useId, useLayoutEffect, useRef } from 'react';
import '@launchpad-ui/tokens/index.css';
import { Slider, SliderFill, SliderThumb, SliderTrack } from '@launchpad-ui/components';
import { CHAT_EFFORTS, EFFORT_LEVELS, type ChatEffortId } from './composer';

export interface EffortTick { id: ChatEffortId; label: string; left: number; reached: boolean; selected: boolean }

/**
 * The slider's ticks, one per level the model takes, each at its stop's share of the track (the thumb sits at the same
 * share). `reached`: at or below the chosen level; `selected`: the chosen level. Neither while Default (or a level the
 * model doesn't take), where the thumb rests hollow mid-track.
 */
export function effortTicks(levels: typeof EFFORT_LEVELS, effort: ChatEffortId): EffortTick[] {
  const last = Math.max(1, levels.length - 1);
  const at = effort === 'default' ? -1 : levels.findIndex(l => l.id === effort);
  return levels.map((level, i) => ({ id: level.id, label: level.label, left: (i / last) * 100, reached: at >= 0 && i <= at, selected: i === at }));
}

/**
 * `levels`: the stops the chat's model takes, low first: all five, or fewer for a GPT model Codex offers fewer for
 * (chat/composer.ts chatModelEffortLevels).
 */
export function EffortSlider({ effort, onChange, levels = EFFORT_LEVELS }: { effort: ChatEffortId; onChange: (id: ChatEffortId) => void; levels?: typeof EFFORT_LEVELS }) {
  const LAST = levels.length - 1;
  /** Where the hollow thumb waits while Default: the middle stop, which says nothing about the model's own effort. */
  const RESTING = Math.floor(LAST / 2);
  const at = levels.findIndex(l => l.id === effort);
  // A level the model doesn't take reads as Default, which is what the turn runs at (the server drops it).
  const isDefault = effort === 'default' || at < 0;
  const index = isDefault ? RESTING : at;
  const shown = isDefault ? CHAT_EFFORTS[0] : levels[index];
  const pick = (value: number | number[]) => {
    const level = levels[Array.isArray(value) ? value[0] : value];
    if (level) onChange(level.id);
  };
  // React Aria words the value with Intl.NumberFormat ("2"); a screen reader should hear the level.
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { input.current?.setAttribute('aria-valuetext', shown.label); });
  const labelId = useId();

  return (
    <div
      className="chat-effort"
      data-default={isDefault ? '' : undefined}
      // From Default, Enter or Space on the thumb picks the stop it rests on, as a tap on it does.
      onKeyDown={e => {
        if (!isDefault || (e.key !== 'Enter' && e.key !== ' ') || e.target !== input.current) return;
        e.preventDefault();
        pick(RESTING);
      }}
    >
      <div className="chat-effort-head">
        <span className="chat-compose-option-heading" id={labelId}>Effort</span>
        <button type="button" className="chat-effort-default" aria-pressed={isDefault} onClick={() => onChange('default')}>
          Default
        </button>
      </div>
      <Slider
        className="chat-effort-slider"
        aria-labelledby={labelId}
        minValue={0}
        maxValue={LAST}
        step={1}
        value={index}
        onChange={pick}
        // A tap on the resting stop changes no value, so Default leaves on the tap's end too.
        onChangeEnd={value => { if (isDefault) pick(value); }}
      >
        <SliderTrack className="chat-effort-track">
          {effortTicks(levels, effort).map(tick => (
            <span
              key={tick.id}
              className="chat-effort-tick"
              style={{ left: `${tick.left}%` }}
              data-reached={tick.reached ? '' : undefined}
              data-selected={tick.selected ? '' : undefined}
              aria-hidden="true"
            />
          ))}
          <SliderFill className="chat-effort-fill" />
          <SliderThumb className="chat-effort-thumb" inputRef={input} />
        </SliderTrack>
      </Slider>
      <div className="chat-effort-readout">
        <span className="chat-effort-name">{shown.label}</span>
        <span className="chat-effort-hint">{shown.hint}</span>
      </div>
    </div>
  );
}
