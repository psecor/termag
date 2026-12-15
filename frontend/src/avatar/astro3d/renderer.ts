// One WebGL2 context per page draws every head (from the original
// astro3d.js). Heads render into tiles of a shared atlas canvas, then each is
// copied to its own 2D canvas, so a page can show hundreds without hitting
// the browser's context limit. Off-screen heads never draw; a head redraws
// only as often as motion.ts's frameRate allows, and a still head (reduced
// motion, or `still`) draws once per change and asks for no frames.
import type { AvatarState } from '../types';
import { FRAME_RATES, SIZES, STATES } from './data';
import { frameRate, headPose, type PoseContext } from './motion';
import type { HeadConfig } from './seed';
import { FRAGMENT_SHADER, VERTEX_SHADER } from './shader';
import { frameUniforms, headUniforms, type HeadUniforms } from './uniforms';

export interface HeadInput {
  cfg: HeadConfig;
  state: AvatarState;
  /** CSS pixels. */
  size: number;
  still: boolean;
}

export interface HeadHandle {
  update(input: HeadInput): void;
  destroy(): void;
}

/** The moment a still is drawn at, so stills are the same whenever they're taken. */
const STILL_T = 1.3;
const ATLAS_W = 2048;
const ATLAS_H = 1024;

const UNIFORMS = [
  'uTile', 'uA', 'uB', 'uC', 'uD', 'uE', 'uF', 'uR', 'uShell', 'uTint', 'uAcc', 'uSt', 'uEyeC', 'uPose', 'uPose2',
  'uEye', 'uMix', 'uRing', 'uFx', 'uFxT', 'uTick', 'uTick2', 'uGlow', 'uLayer', 'uCam',
] as const;
type UniformName = (typeof UNIFORMS)[number];

interface Head {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  input: HeadInput;
  u: HeadUniforms;
  tile: number;
  visible: boolean;
  dirty: boolean;
  next: number;
  stateAt: number;
  from: PoseContext['state'];
}

export interface RendererStats {
  /** Head tiles drawn since the renderer started. */
  draws: number;
  /** Frames the loop has run. */
  frames: number;
}

const now = () => performance.now() / 1000;

/**
 * When a head may draw again, at `fps`. The schedule advances by whole
 * intervals from the last due time, so a display faster than the cap (144 Hz)
 * averages the cap instead of drawing on every tick that lands a little early;
 * after a stall it restarts from now, with a little slack for frame jitter.
 */
export function nextDue(prevDue: number, t: number, fps: number): number {
  if (fps <= 0) return Infinity;
  const interval = 1 / fps;
  if (Number.isFinite(prevDue) && prevDue > t - interval) return prevDue + interval;
  return t + interval - Math.min(0.004, interval / 4);
}
const smooth = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

export class AtlasRenderer {
  readonly stats: RendererStats = { draws: 0, frames: 0 };
  private readonly heads = new Set<Head>();
  private readonly byCanvas = new WeakMap<Element, Head>();
  private readonly io: IntersectionObserver | null;
  private loc = {} as Record<UniformName, WebGLUniformLocation | null>;
  private raf = 0;
  private lost = false;

  /** A renderer, or null where WebGL2 (or the shader) isn't available. Creates the page's one context. */
  static create(): AtlasRenderer | null {
    if (typeof document === 'undefined') return null;
    const atlas = document.createElement('canvas');
    atlas.width = ATLAS_W;
    atlas.height = ATLAS_H;
    const gl = atlas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: true, powerPreference: 'low-power',
    }) as WebGL2RenderingContext | null;
    if (!gl) return null;
    try {
      return new AtlasRenderer(atlas, gl);
    } catch (err) {
      // the shader didn't build here: give the context back, so it doesn't count against the page's limit
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      console.warn('[avatar] 3D heads unavailable:', err);
      return null;
    }
  }

  private constructor(private readonly atlas: HTMLCanvasElement, private readonly gl: WebGL2RenderingContext) {
    this.setup();
    this.io = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(entries => {
        for (const e of entries) {
          const h = this.byCanvas.get(e.target);
          if (!h) continue;
          h.visible = e.isIntersecting;
          if (h.visible) { h.dirty = true; this.wake(); }
        }
      }, { rootMargin: '80px' })
      : null;
    atlas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.lost = true; });
    atlas.addEventListener('webglcontextrestored', () => {
      // stay lost (no frames) unless the program rebuilds on the restored context
      try {
        this.setup();
      } catch (err) {
        console.warn('[avatar] 3D heads could not recover from a lost WebGL context:', err);
        return;
      }
      this.lost = false;
      for (const h of this.heads) h.dirty = true;
      this.wake();
    });
  }

  private setup() {
    const gl = this.gl;
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader failed to compile');
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'shader failed to link');
    gl.useProgram(prog);
    gl.bindVertexArray(gl.createVertexArray());
    for (const n of UNIFORMS) this.loc[n] = gl.getUniformLocation(prog, n);
    gl.enable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
  }

  /** Draws a head into `canvas` (sized here) until destroy(). */
  mount(canvas: HTMLCanvasElement, input: HeadInput): HeadHandle {
    const ctx = canvas.getContext('2d');
    if (!ctx) return { update() {}, destroy() {} };
    const h: Head = {
      canvas, ctx, input, u: headUniforms(input.cfg), tile: 0,
      visible: !this.io, dirty: true, next: 0, stateAt: -10, from: input.state,
    };
    this.size(h);
    this.heads.add(h);
    this.byCanvas.set(canvas, h);
    this.io?.observe(canvas);
    this.wake();
    return {
      update: next => {
        const prev = h.input;
        // a config equal to the last one (a fresh object from a re-render) changes nothing
        if (next.cfg !== prev.cfg && JSON.stringify(next.cfg) === JSON.stringify(prev.cfg)) next = { ...next, cfg: prev.cfg };
        if (next.cfg !== prev.cfg) h.u = headUniforms(next.cfg);
        // a state change starts its expression morph now, at full rate, whatever the old schedule said
        if (next.state !== prev.state) { h.from = prev.state; h.stateAt = now(); h.next = 0; }
        h.input = next;
        if (next.size !== prev.size) this.size(h);
        if (next.cfg !== prev.cfg || next.state !== prev.state || next.size !== prev.size || next.still !== prev.still) {
          h.dirty = true;
          this.wake();
        }
      },
      destroy: () => {
        this.heads.delete(h);
        this.byCanvas.delete(canvas);
        this.io?.unobserve(canvas);
      },
    };
  }

  /** A still image of a head, as a PNG data URI (notifications, a page that can't animate). */
  still(input: Omit<HeadInput, 'still'>, scale = 2): string | null {
    if (this.lost) return null;
    const px = Math.round(input.size * scale);
    const tile = Math.min(SIZES.maxTile, px);
    this.drawTile({ ...input, still: true }, headUniforms(input.cfg), input.state, -10, 0, 0, tile, STILL_T);
    const out = document.createElement('canvas');
    out.width = out.height = px;
    const ctx = out.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.atlas, 0, this.atlas.height - tile, tile, tile, 0, 0, px, px);
    return out.toDataURL('image/png');
  }

  private size(h: Head) {
    const dpr = Math.min(2, (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1);
    const s = h.input.size;
    h.canvas.width = h.canvas.height = Math.round(s * dpr);
    h.tile = Math.min(SIZES.maxTile, Math.round(s * dpr * (s < SIZES.supersampleBelow ? 2 : 1)));
  }

  private drawTile(input: HeadInput, u: HeadUniforms, from: AvatarState, stateAt: number, x: number, y: number, w: number, t: number) {
    const gl = this.gl, L = this.loc;
    const small = input.size < SIZES.smallBelow;
    const pose = headPose({ cfg: input.cfg, state: input.state, size: input.size, still: input.still }, t);
    const mix = input.still ? 1 : smooth((now() - stateAt) / FRAME_RATES.transitionSeconds);
    const fromExpr = mix >= 1 ? pose.expression : STATES[from].expression;
    const f = frameUniforms(u, { pose, state: input.state, small, t: input.still ? STILL_T : t, from: fromExpr, mix, phase: input.cfg.phase });
    gl.viewport(x, y, w, w);
    gl.scissor(x, y, w, w);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform4f(L.uTile, x, y, w, w);
    gl.uniform4i(L.uA, ...u.A); gl.uniform4i(L.uB, ...u.B); gl.uniform4i(L.uC, ...u.C); gl.uniform4i(L.uD, ...u.D);
    gl.uniform4i(L.uE, ...f.E); gl.uniform4i(L.uF, ...u.F);
    gl.uniform3f(L.uR, ...u.R); gl.uniform3f(L.uShell, ...u.shell); gl.uniform3f(L.uTint, ...u.tint); gl.uniform3f(L.uAcc, ...u.acc);
    gl.uniform3f(L.uSt, ...f.status); gl.uniform3f(L.uEyeC, ...f.eyeColour);
    gl.uniform4f(L.uPose, ...f.pose); gl.uniform4f(L.uPose2, ...f.pose2); gl.uniform4f(L.uEye, ...f.eye);
    gl.uniform4f(L.uMix, ...f.mix); gl.uniform4f(L.uRing, ...f.ring); gl.uniform4f(L.uFx, ...f.fx); gl.uniform4f(L.uFxT, ...f.fxT);
    gl.uniform4f(L.uTick, ...f.tick); gl.uniform3f(L.uTick2, ...f.tick2);
    gl.uniform1f(L.uGlow, f.glow); gl.uniform1i(L.uLayer, 0); gl.uniform2f(L.uCam, ...f.cam);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.stats.draws++;
  }

  private ctxOf(h: Head): PoseContext {
    return { cfg: h.input.cfg, state: h.input.state, size: h.input.size, still: h.input.still };
  }

  private wants(h: Head, t: number): boolean {
    if (!h.visible || !h.canvas.isConnected) return false;
    if (h.dirty) return true;
    return frameRate(this.ctxOf(h), t, now() - h.stateAt) > 0 && t >= h.next;
  }

  private frame = () => {
    this.raf = 0;
    if (this.lost) return;
    this.stats.frames++;
    const t = now();
    let x = 0, y = 0, row = 0;
    let batch: Array<{ h: Head; bx: number; by: number }> = [];
    const flush = () => {
      for (const { h, bx, by } of batch) {
        h.ctx.clearRect(0, 0, h.canvas.width, h.canvas.height);
        h.ctx.drawImage(this.atlas, bx, this.atlas.height - by - h.tile, h.tile, h.tile, 0, 0, h.canvas.width, h.canvas.height);
      }
      batch = [];
      x = 0; y = 0; row = 0;
    };
    for (const h of this.heads) {
      if (!this.wants(h, t)) continue;
      if (x + h.tile > ATLAS_W) { x = 0; y += row; row = 0; }
      if (y + h.tile > ATLAS_H) flush();
      this.drawTile(h.input, h.u, h.from, h.stateAt, x, y, h.tile, t);
      batch.push({ h, bx: x, by: y });
      x += h.tile;
      row = Math.max(row, h.tile);
      h.dirty = false;
      const fps = frameRate(this.ctxOf(h), t, now() - h.stateAt);
      h.next = nextDue(h.next, t, fps);
    }
    flush();
    // keep going while any visible head can move; otherwise sleep until a change wakes us
    for (const h of this.heads) {
      if (h.visible && h.canvas.isConnected && (h.dirty || !h.input.still)) { this.wake(); break; }
    }
  };

  private wake() {
    if (!this.raf && typeof requestAnimationFrame === 'function') this.raf = requestAnimationFrame(this.frame);
  }
}

let shared: AtlasRenderer | null | undefined;

/** The page's renderer, created on first use; null where 3D heads can't be drawn. */
export function sharedAtlasRenderer(): AtlasRenderer | null {
  if (shared === undefined) shared = AtlasRenderer.create();
  return shared;
}

export function resetAtlasRendererForTests() {
  shared = undefined;
}
