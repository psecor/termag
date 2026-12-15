// @ts-check

const GLYPHS = [
  [7, 5, 7, 4, 4],
  [6, 5, 6, 5, 5],
  [7, 4, 6, 4, 7],
  [3, 4, 2, 1, 6],
  [3, 4, 2, 1, 6],
];
const STEP = 450;
const CYCLE = 9000;
const SET = GLYPHS.length * STEP;

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.6,
  fps: 20,
  create() {
    let elapsed = SET;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        elapsed = (elapsed + dt) % CYCLE;
        const fade = elapsed < 7600 ? 1 : Math.max(0, 1 - (elapsed - 7600) / 900);
        const left = Math.round(width / 2) - 19;
        ctx.fillStyle = palette === 'light' ? '#962a1b' : '#f7a093';

        for (let i = 0; i < GLYPHS.length; i++) {
          const shown = Math.min(1, Math.max(0, (elapsed - i * STEP) / 200));
          if (shown <= 0) break;
          ctx.globalAlpha = shown * fade;
          const rows = GLYPHS[i];
          for (let y = 0; y < rows.length; y++) {
            for (let x = 0; x < 3; x++) {
              if (rows[y] & (4 >> x)) ctx.fillRect(left + i * 8 + x * 2, 1 + y * 2, 2, 2);
            }
          }
        }
        ctx.globalAlpha = 1;
      },
    };
  },
};
