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
        const cycle = 16000;
        elapsed = (elapsed + dt) % cycle;
        const glint = 5 + 5 * Math.sin(elapsed / cycle * 2 * Math.PI);
        ctx.fillStyle = palette === 'light' ? '#805016' : '#f2c17e';
        ctx.globalAlpha = 0.5;
        ctx.fillRect(center - 36, 1, 73, 1);
        for (let tick = 0; tick <= 10; tick++) {
          const x = center - 35 + 7 * tick;
          ctx.globalAlpha = 0.46 + 0.34 * Math.max(0, 1 - Math.abs(tick - glint) / 2);
          ctx.fillRect(x, 2, 1, tick % 5 === 0 ? 4 : 2);
        }
      },
    };
  },
};
