// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.58,
  fps: 20,
  create() {
    const stars = [[-37, 6, 0.8], [-23, 10, 0.65], [-14, 5, 0.55], [16, 7, 0.7], [27, 10, 0.55], [39, 5, 0.8]];
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        const center = Math.round(width / 2);
        const cycle = 9600;
        elapsed = (elapsed + dt) % cycle;
        ctx.fillStyle = palette === 'light' ? '#494785' : '#b5b8ff';
        ctx.globalAlpha = 0.9;
        ctx.beginPath();
        ctx.moveTo(center + 1.5, 3);
        ctx.bezierCurveTo(center - 6, 3, center - 6, 14, center + 2.5, 13);
        ctx.bezierCurveTo(center - 2, 11, center - 2.5, 6, center + 1.5, 3);
        ctx.closePath();
        ctx.fill();

        for (const [x, y, radius] of stars) {
          ctx.globalAlpha = 0.7 + 0.25 * Math.cos((elapsed / cycle + x / 24) * 2 * Math.PI);
          ctx.beginPath();
          ctx.arc(center + x, y, radius, 0, 2 * Math.PI);
          ctx.fill();
        }
      },
    };
  },
};
