// A stand-in for WebGL2, 2D canvases, requestAnimationFrame, the clock and
// IntersectionObserver, for tests of canvas renderers under jsdom (which has
// none of them). Records what the code under test asked for, and lets a test
// step frames and scroll elements in and out of view.
import { vi } from 'vitest';

export interface FakeWebgl {
  /** webgl2 contexts created. */
  contexts: number;
  /** drawArrays calls. */
  draws: number;
  /** Advance the clock by `seconds` and run the frames requested meanwhile, at `fps`. */
  run(seconds: number, fps?: number): void;
  /** Frames waiting to run. */
  pending(): number;
  /** Move elements in or out of view (fires the IntersectionObserver for those that changed). */
  setVisible(els: Element[], visible: boolean): void;
  /** Make the next webgl2 context request fail (no WebGL2 here). */
  failContexts(): void;
  /** Make shaders fail (or succeed again) to compile. */
  failShaders(fail: boolean): void;
  /** The canvas that holds the webgl2 context, and how often its context was given back (WEBGL_lose_context). */
  glCanvas(): HTMLCanvasElement | null;
  lostContexts: number;
  restore(): void;
}

export function installFakeWebgl(): FakeWebgl {
  let clock = 1000;
  let rafs: Array<() => void> = [];
  let fail = false;
  let failShaders = false;
  let glCanvas: HTMLCanvasElement | null = null;
  const shown = new WeakMap<Element, boolean>();
  const observers: Array<{ cb: IntersectionObserverCallback; els: Set<Element>; self: IntersectionObserver }> = [];

  const state: FakeWebgl = {
    contexts: 0,
    draws: 0,
    run(seconds, fps = 60) {
      const steps = Math.round(seconds * fps);
      for (let i = 0; i < steps; i++) {
        clock += 1000 / fps;
        const due = rafs;
        rafs = [];
        for (const cb of due) cb();
      }
    },
    pending: () => rafs.length,
    setVisible(els, visible) {
      // like the real observer, report only the elements whose visibility changed
      const changed = els.filter(e => (shown.get(e) ?? false) !== visible);
      for (const e of changed) shown.set(e, visible);
      for (const o of observers) {
        const entries = changed.filter(e => o.els.has(e)).map(target => ({ target, isIntersecting: visible }) as unknown as IntersectionObserverEntry);
        if (entries.length) o.cb(entries, o.self);
      }
    },
    failContexts() { fail = true; },
    failShaders(v) { failShaders = v; },
    glCanvas: () => glCanvas,
    lostContexts: 0,
    restore() { vi.restoreAllMocks(); vi.unstubAllGlobals(); },
  };

  const gl = new Proxy({} as Record<string | symbol, unknown>, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key === 'string' && /^[A-Z_0-9]+$/.test(key)) return key;
      if (key === 'drawArrays') return () => { state.draws++; };
      if (key === 'getShaderParameter' || key === 'getProgramParameter') return () => !failShaders;
      if (key === 'getShaderInfoLog' || key === 'getProgramInfoLog') return () => 'fake compile error';
      if (key === 'getExtension') return (name: string) => (name === 'WEBGL_lose_context' ? { loseContext: () => { state.lostContexts++; } } : null);
      if (key === 'getUniformLocation') return (_p: unknown, name: string) => ({ name });
      if (key === 'createShader' || key === 'createProgram' || key === 'createVertexArray') return () => ({});
      if (key === 'isContextLost') return () => false;
      return () => undefined;
    },
  });
  const ctx2d = {
    clearRect() {}, drawImage() {}, imageSmoothingEnabled: true, imageSmoothingQuality: 'high',
  };

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, type: string) {
    if (type === 'webgl2') {
      if (fail) return null;
      state.contexts++;
      glCanvas = this;
      return gl as unknown as WebGL2RenderingContext;
    }
    if (type === '2d') return ctx2d as unknown as CanvasRenderingContext2D;
    return null;
  } as typeof HTMLCanvasElement.prototype.getContext);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => 'data:image/png;base64,FAKE');
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { rafs.push(() => cb(clock)); return rafs.length; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: IntersectionObserverCallback) { observers.push({ cb, els: this.els, self: this as unknown as IntersectionObserver }); }
    els = new Set<Element>();
    observe(el: Element) { this.els.add(el); }
    unobserve(el: Element) { this.els.delete(el); }
    disconnect() { this.els.clear(); }
  });
  return state;
}
