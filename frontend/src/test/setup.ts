// Run before every test file (vitest.config.ts). React Aria's overlays (LaunchPad's
// popovers, menus and modals, the sidebar's item menu among them) read a CSP nonce
// through CSS.escape, which jsdom lacks.
const css = globalThis as { CSS?: { escape?: (s: string) => string } };
css.CSS ??= {};
css.CSS.escape ??= (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);

// jsdom has no canvas: getContext logs "not implemented" and returns null. xterm 6's
// overview ruler, which sizes its scrollbar (components/terminalEngine.ts), throws
// on open() without a 2d context, so every test that mounts a pane would. That one
// canvas gets the four members the ruler uses; every other canvas gets null quietly.
if (typeof HTMLCanvasElement !== 'undefined') {
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
    if (type !== '2d' || !this.classList.contains('xterm-decoration-overview-ruler')) return null;
    return { clearRect: () => {}, fillRect: () => {}, lineWidth: 1, fillStyle: '' } as unknown as CanvasRenderingContext2D;
  } as typeof HTMLCanvasElement.prototype.getContext;
}
