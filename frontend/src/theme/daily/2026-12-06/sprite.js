// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.58,
  fps: 20,
  create() {
    const ripples = [[-30, 10, 10], [20, 10, 10], [-15, 13, 8], [7, 13, 8], [-5, 15, 10]];
    const cycle = 9600;
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        const center = Math.round(width / 2);
        elapsed = (elapsed + dt) % cycle;
        ctx.fillStyle = palette === 'light' ? '#833653' : '#f2a8c0';
        ctx.globalAlpha = 0.94;
        ctx.beginPath();
        ctx.arc(center, 9, 6, Math.PI, 2 * Math.PI);
        ctx.fill();

        for (const [x, y, length] of ripples) {
          ctx.globalAlpha = 0.55 + 0.22 * Math.cos((elapsed / cycle + y / 12) * 2 * Math.PI);
          ctx.fillRect(center + x, y, length, 1);
        }
      },
    };
  },
};
