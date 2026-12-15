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

        const cycle = 13000;
        elapsed = (elapsed + dt) % cycle;
        const center = Math.round(width / 2);
        ctx.fillStyle = palette === 'light' ? '#80371f' : '#ffc188';

        ctx.fillRect(center - 2, 1, 5, 1);
        ctx.fillRect(center - 4, 2, 9, 1);
        ctx.fillRect(center - 3, 3, 1, 1);
        ctx.fillRect(center + 3, 3, 1, 1);
        ctx.fillRect(center - 1, 4, 3, 2);

        for (let i = 0; i < 3; i++) {
          const distance = 10 + i * 6;
          ctx.globalAlpha = 0.54 + 0.24 * Math.cos(2 * Math.PI * (elapsed / cycle - i / 7));
          ctx.fillRect(center - distance - 2, 4, 2, 1);
          ctx.fillRect(center + distance + 1, 4, 2, 1);
        }
        ctx.globalAlpha = 1;
      },
    };
  },
};
