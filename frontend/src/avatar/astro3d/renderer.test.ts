// @vitest-environment jsdom
// The renderer's performance contract, as the designer's demo measured it in
// Chrome: one WebGL context per page, off-screen heads never draw,
// 200 small heads stay within a draw budget, and still heads (reduced motion)
// hold still. jsdom has no GPU, so this counts work instead of timing frames.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeWebgl, type FakeWebgl } from '../../test/fakeWebgl';
import { AVATAR_STATES } from '../types';
import { FRAME_RATES } from './data';
import { AtlasRenderer, nextDue, resetAtlasRendererForTests, sharedAtlasRenderer, type HeadHandle, type HeadInput } from './renderer';
import { headFromIdentity } from './seed';

let fake: FakeWebgl;

function canvases(n: number): HTMLCanvasElement[] {
  return Array.from({ length: n }, () => document.body.appendChild(document.createElement('canvas')));
}
function input(i: number, over: Partial<HeadInput> = {}): HeadInput {
  return { cfg: headFromIdentity({ name: `agent ${i}` }), state: AVATAR_STATES[i % AVATAR_STATES.length], size: 24, still: false, ...over };
}

beforeEach(() => {
  fake = installFakeWebgl();
  resetAtlasRendererForTests();
});

afterEach(() => {
  document.body.innerHTML = '';
  resetAtlasRendererForTests();
  fake.restore();
});

describe('AtlasRenderer', () => {
  it('uses one WebGL context for the whole page, however many heads', () => {
    const r = sharedAtlasRenderer()!;
    const els = canvases(200);
    els.forEach((c, i) => r.mount(c, input(i)));
    expect(sharedAtlasRenderer()).toBe(r);
    expect(fake.contexts).toBe(1);
  });

  it('is unavailable, not broken, where WebGL2 is missing', () => {
    fake.failContexts();
    expect(sharedAtlasRenderer()).toBeNull();
    expect(AtlasRenderer.create()).toBeNull();
  });

  it('gives the context back when the shader cannot be built here', () => {
    fake.failShaders(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(sharedAtlasRenderer()).toBeNull();
    expect(fake.lostContexts).toBe(1);
    expect(warn).toHaveBeenCalled();
  });

  it('stays paused after a lost context it cannot rebuild, and resumes after one it can', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = sharedAtlasRenderer()!;
    const [c] = canvases(1);
    r.mount(c, input(0, { size: 96 }));
    fake.setVisible([c], true);
    fake.run(0.5);
    const gl = fake.glCanvas()!;
    gl.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    fake.run(0.5);
    const drawn = fake.draws;
    fake.failShaders(true);
    gl.dispatchEvent(new Event('webglcontextrestored'));
    fake.run(1);
    expect(fake.draws).toBe(drawn);
    expect(fake.pending()).toBe(0);
    // still lost: it refuses to draw, even on request
    expect(r.still({ cfg: headFromIdentity({ name: 'Kit' }), state: 'done', size: 64 })).toBeNull();
    expect(fake.draws).toBe(drawn);
    fake.failShaders(false);
    gl.dispatchEvent(new Event('webglcontextrestored'));
    fake.run(1);
    expect(fake.draws).toBeGreaterThan(drawn);
  });

  it('never draws a head that is off screen, and draws it once it scrolls into view', () => {
    const r = sharedAtlasRenderer()!;
    const els = canvases(20);
    els.forEach((c, i) => r.mount(c, input(i, { size: 96 })));
    fake.run(2);
    expect(fake.draws).toBe(0);
    fake.setVisible(els.slice(0, 5), true);
    fake.run(1);
    expect(fake.draws).toBeGreaterThan(0);
    const drawn = fake.draws;
    fake.setVisible(els.slice(0, 5), false);
    fake.run(2);
    expect(fake.draws).toBe(drawn);
  });

  it('perf smoke: 200 small heads in every state stay within the draw budget', () => {
    const r = sharedAtlasRenderer()!;
    const els = canvases(200);
    els.forEach((c, i) => r.mount(c, input(i)));
    fake.setVisible(els, true);
    fake.run(1); // first paint: every head once, plus their opening frames
    const before = fake.draws;
    const t0 = Date.now();
    fake.run(10);
    const perSecond = (fake.draws - before) / 10;
    const msPerFrame = (Date.now() - t0) / 600;
    // the fastest any small head may go while idle in a state is 30 fps (needs you)
    expect(perSecond).toBeLessThan(200 * FRAME_RATES.small.needs);
    // but every head keeps moving: working, needing you and effects all redraw
    expect(perSecond).toBeGreaterThan(200 * FRAME_RATES.small.effect * 0.8);
    // generous: the demo measured 0.15 ms of script a frame with a real GPU
    expect(msPerFrame).toBeLessThan(12);
  });

  it('holds still heads still: each draws once, then no frames are asked for', () => {
    const r = sharedAtlasRenderer()!;
    const els = canvases(50);
    els.forEach((c, i) => r.mount(c, input(i, { still: true, size: i % 2 ? 24 : 128 })));
    fake.setVisible(els, true);
    fake.run(0.1);
    expect(fake.draws).toBe(50);
    fake.run(5);
    expect(fake.draws).toBe(50);
    expect(fake.pending()).toBe(0);
  });

  it('redraws a still head when its state changes, and only then', () => {
    const r = sharedAtlasRenderer()!;
    const [c] = canvases(1);
    const h: HeadHandle = r.mount(c, input(0, { still: true, state: 'working' }));
    fake.setVisible([c], true);
    fake.run(1);
    expect(fake.draws).toBe(1);
    h.update(input(0, { still: true, state: 'needs' }));
    fake.run(1);
    expect(fake.draws).toBe(2);
    h.update(input(0, { still: true, state: 'needs' }));
    fake.run(1);
    expect(fake.draws).toBe(2);
  });

  it('morphs a small head into its new state at full rate, whatever its old schedule', () => {
    const r = sharedAtlasRenderer()!;
    const [c] = canvases(1);
    const steady = { ...headFromIdentity({ name: 'agent 0' }), energy: 'steady' as const, phase: 0 };
    const h = r.mount(c, { cfg: steady, state: 'asleep', size: 24, still: false });
    fake.setVisible([c], true);
    fake.run(1);
    h.update({ cfg: steady, state: 'done', size: 24, still: false });
    const before = fake.draws;
    fake.run(0.3); // the morph: 18 ticks at 60 Hz
    expect(fake.draws - before).toBeGreaterThanOrEqual(15);
  });

  it('runs big live heads at up to 60 fps', () => {
    const r = sharedAtlasRenderer()!;
    const [c] = canvases(1);
    r.mount(c, input(0, { size: 128, state: 'asleep' }));
    fake.setVisible([c], true);
    fake.run(1);
    const before = fake.draws;
    fake.run(2);
    expect((fake.draws - before) / 2).toBeGreaterThan(50);
    expect((fake.draws - before) / 2).toBeLessThanOrEqual(61);
  });

  it.each([60, 120, 144, 240])('holds a big head to 60 fps on a %i Hz display', hz => {
    const r = sharedAtlasRenderer()!;
    const [c] = canvases(1);
    r.mount(c, input(0, { size: 128, state: 'asleep' }));
    fake.setVisible([c], true);
    fake.run(1, hz);
    const before = fake.draws;
    fake.run(3, hz);
    const perSecond = (fake.draws - before) / 3;
    expect(perSecond).toBeLessThanOrEqual(61);
    expect(perSecond).toBeGreaterThan(hz === 60 ? 55 : 45);
  });

  it('stops drawing a head once it is destroyed, and sleeps when none are left', () => {
    const r = sharedAtlasRenderer()!;
    const [c] = canvases(1);
    const h = r.mount(c, input(0, { size: 96 }));
    fake.setVisible([c], true);
    fake.run(0.5);
    h.destroy();
    const drawn = fake.draws;
    fake.run(2);
    expect(fake.draws).toBe(drawn);
    expect(fake.pending()).toBe(0);
  });

  it('schedules whole intervals from the last due time, and restarts after a stall', () => {
    expect(nextDue(10, 10.001, 60)).toBeCloseTo(10 + 1 / 60);
    expect(nextDue(10, 30, 60)).toBeCloseTo(30 + 1 / 60 - 0.004);
    expect(nextDue(0, 5, 0)).toBe(Infinity);
  });

  it('makes a still image without a canvas on screen', () => {
    const r = sharedAtlasRenderer()!;
    expect(r.still({ cfg: headFromIdentity({ name: 'Kit' }), state: 'done', size: 64 })).toMatch(/^data:image\/png/);
  });
});
