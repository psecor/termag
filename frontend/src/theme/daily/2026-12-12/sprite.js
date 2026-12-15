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
        const cycle = 10000;
        elapsed = (elapsed + dt) % cycle;
        ctx.fillStyle = palette === 'light' ? '#77501f' : '#f1c782';
        ctx.fillRect(center + 1, 1, 1, 1);
        ctx.fillRect(center + 2, 2, 1, 1);
        ctx.fillRect(center + 2, 3, 2, 3);
        ctx.fillRect(center + 1, 6, 2, 1);
        ctx.fillRect(center - 2, 7, 4, 1);

        ctx.globalAlpha = 0.5 + 0.3 * Math.cos(elapsed / cycle * 2 * Math.PI);
        ctx.fillRect(center - 15, 4, 3, 1);
        ctx.fillRect(center - 14, 3, 1, 3);
        ctx.globalAlpha = 0.5;
        ctx.fillRect(center + 16, 4, 1, 1);
      },
    };
  },
};
