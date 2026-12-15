// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.6,
  fps: 16,
  create() {
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        const center = Math.round(width / 2);
        const cycle = 8000;
        elapsed = (elapsed + dt) % cycle;
        ctx.fillStyle = palette === 'light' ? '#543a94' : '#c8bdff';
        ctx.fillRect(center - 4, 3, 9, 3);
        ctx.fillRect(center - 2, 2, 5, 1);
        ctx.fillRect(center + 2, 1, 1, 1);
        ctx.fillRect(center - 5, 6, 1, 1);
        ctx.fillRect(center + 5, 6, 1, 1);
        ctx.fillRect(center - 7, 7, 3, 1);
        ctx.fillRect(center + 5, 7, 3, 1);

        ctx.globalAlpha = 0.45 + 0.25 * Math.cos(elapsed / cycle * 2 * Math.PI);
        for (let i = 1; i <= 3; i++) {
          ctx.fillRect(center - i * 9, 7 - i, 2, 1);
          ctx.fillRect(center + i * 9 - 1, 7 - i, 2, 1);
        }
      },
    };
  },
};
