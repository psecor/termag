// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.58,
  fps: 20,
  create() {
    const studs = [[-34, 12, 1.1], [-23, 8, 0.9], [-15, 5, 0.7], [15, 5, 0.7], [23, 8, 0.9], [34, 12, 1.1]];
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        const center = Math.round(width / 2);
        const cycle = 8400;
        elapsed = (elapsed + dt) % cycle;
        const amber = palette === 'light' ? '#704900' : '#f3cb75';
        ctx.strokeStyle = amber;
        ctx.lineWidth = 1;
        ctx.globalAlpha = 0.62;
        ctx.beginPath();
        ctx.moveTo(center - 10, 3);
        ctx.lineTo(center - 30, 13);
        ctx.moveTo(center + 10, 3);
        ctx.lineTo(center + 30, 13);
        ctx.stroke();

        ctx.fillStyle = amber;
        ctx.globalAlpha = 0.9;
        ctx.fillRect(center - 0.5, 4, 1, 2);
        ctx.fillRect(center - 0.75, 8, 1.5, 4);

        for (const [x, y, radius] of studs) {
          ctx.globalAlpha = 0.72 + 0.22 * Math.cos((elapsed / cycle - y / 18) * 2 * Math.PI);
          ctx.beginPath();
          ctx.arc(center + x, y, radius, 0, 2 * Math.PI);
          ctx.fill();
        }
      },
    };
  },
};
