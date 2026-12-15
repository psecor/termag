// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.6,
  fps: 20,
  create() {
    const cycle = 12000;
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        const center = Math.round(width / 2);
        elapsed = (elapsed + dt) % cycle;
        const tint = palette === 'light' ? '#465d28' : '#c9e5a0';
        ctx.fillStyle = tint;
        ctx.strokeStyle = tint;
        ctx.globalAlpha = 0.38;
        ctx.beginPath();
        ctx.ellipse(center, 8, 18, 4, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 0.7;
        ctx.beginPath();
        ctx.arc(center, 8, 5, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = 0.8;
        ctx.fillStyle = palette === 'light' ? '#ffffff' : '#0d1117';
        ctx.fillRect(center - 3, 7, 6, 1);
        ctx.fillRect(center - 2, 10, 4, 1);

        const angle = elapsed / cycle * 2 * Math.PI;
        ctx.globalAlpha = 1;
        ctx.fillStyle = tint;
        ctx.beginPath();
        ctx.arc(center + 18 * Math.cos(angle), 8 + 4 * Math.sin(angle), 1.5, 0, Math.PI * 2);
        ctx.fill();
      },
    };
  },
};
