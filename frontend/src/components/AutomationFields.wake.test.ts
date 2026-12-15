import { describe, expect, it } from 'vitest';
import { boxUpWords, wakeWords } from './AutomationFields';

// The Box section's words (the approved mock).
describe('wakeWords', () => {
  it('says what waking costs: the box by name, about how long a day, and that it costs money', () => {
    expect(wakeWords({ wake: true, box: 'dev-box', minutesPerDay: 60 }))
      .toBe("This starts dev-box on schedule. Each run wakes it if it's asleep and keeps it up until the run ends: runs at their time limit come to about 1 h a day on this schedule, and the box can stay up a while after each. The box costs money while it runs.");
    // Run time, not uptime: never more than a day (Devin, #2312).
    expect(wakeWords({ wake: true, box: 'dev-box', minutesPerDay: 96 * 60 })).toContain('runs at their time limit come to all day on this schedule');
    expect(wakeWords({ wake: true, box: null, minutesPerDay: null }))
      .toBe("This starts the box on schedule. Each run wakes it if it's asleep and keeps it up until the run ends. The box costs money while it runs.");
  });

  it('says what off means: due runs skip while it sleeps, and Run now still wakes it', () => {
    expect(wakeWords({ wake: false, box: 'dev-box', minutesPerDay: 60 }))
      .toBe('Runs due while dev-box sleeps are skipped, and the run list says so. Run now still wakes it.');
  });
});

describe('boxUpWords', () => {
  it('rounds to hours from an hour, minutes below', () => {
    expect(boxUpWords(25)).toBe('25 min');
    expect(boxUpWords(90)).toBe('2 h');
  });
});
