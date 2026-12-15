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

        const cycle = 14000;
        elapsed = (elapsed + dt) % cycle;
        const center = Math.round(width / 2);
        ctx.fillStyle = palette === 'light' ? '#53477e' : '#c7c5f3';
        for (let i = 0; i < 5; i++) {
          const x = center + (i - 2) * 11;
          const y = i % 2 === 0 ? 2 : 3;
          ctx.globalAlpha = 0.66 + 0.2 * Math.cos(2 * Math.PI * (elapsed / cycle - i / 6));
          ctx.fillRect(x, y, 3, 1);
          ctx.fillRect(x + 1, y + 1, 3, 1);
          ctx.fillRect(x + 2, y + 2, 1, 1);
        }
      },
    };
  },
};
