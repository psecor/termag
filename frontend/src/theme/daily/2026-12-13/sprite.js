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
        const cycle = 12000;
        elapsed = (elapsed + dt) % cycle;
        ctx.fillStyle = palette === 'light' ? '#216065' : '#83d9de';
        ctx.fillRect(center, 1, 1, 1);
        ctx.fillRect(center - 6, 2, 1, 1);
        ctx.fillRect(center + 6, 2, 1, 1);
        ctx.beginPath();
        ctx.arc(center + 0.5, 5, 2.5, Math.PI, 2 * Math.PI);
        ctx.fill();

        const shimmer = 0.28 * Math.cos(elapsed / cycle * 2 * Math.PI);
        ctx.globalAlpha = 0.56 + shimmer;
        ctx.fillRect(center - 16, 3, 2, 1);
        ctx.fillRect(center + 14, 2, 2, 1);
        ctx.globalAlpha = 0.56 - shimmer;
        ctx.fillRect(center - 25, 4, 1, 1);
        ctx.fillRect(center + 25, 4, 1, 1);
      },
    };
  },
};
