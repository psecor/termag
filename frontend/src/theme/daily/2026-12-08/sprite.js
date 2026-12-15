// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.6,
  fps: 16,
  create() {
    const cycle = 10000;
    const stars = [
      { x: -25, y: 9, radius: 1.2, phase: 0 },
      { x: 17, y: 5, radius: 1, phase: 2 },
      { x: 28, y: 11, radius: 1.3, phase: 4 },
    ];
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        const center = Math.round(width / 2);
        const light = palette === 'light';
        const tint = light ? '#554593' : '#c4bdff';
        elapsed = (elapsed + dt) % cycle;
        const angle = elapsed / cycle * 2 * Math.PI;

        ctx.globalAlpha = 0.82;
        ctx.fillStyle = light ? '#eae6fb' : '#151325';
        ctx.beginPath();
        ctx.arc(center, 8, 5, 0, 2 * Math.PI);
        ctx.fill();
        ctx.strokeStyle = tint;
        ctx.globalAlpha = 0.34;
        ctx.stroke();

        ctx.lineWidth = 1.4;
        ctx.globalAlpha = 0.94;
        ctx.beginPath();
        ctx.arc(center, 8, 5, 0.73 * Math.PI, 1.24 * Math.PI);
        ctx.stroke();
        ctx.lineWidth = 1;

        ctx.fillStyle = tint;
        for (const star of stars) {
          ctx.globalAlpha = 0.7 + 0.23 * Math.cos(angle + star.phase);
          ctx.beginPath();
          ctx.arc(center + star.x, star.y, star.radius, 0, 2 * Math.PI);
          ctx.fill();
        }
      },
    };
  },
};
