// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.6,
  fps: 16,
  create() {
    const cycle = 12000;
    const wisps = [
      { left: -23, right: 13, y: 1, phase: 0 },
      { left: -15, right: 27, y: 3, phase: 2 },
      { left: -28, right: 6, y: 5, phase: 4 },
    ];
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        const center = Math.round(width / 2);
        elapsed = (elapsed + dt) % cycle;
        const angle = elapsed / cycle * 2 * Math.PI;
        ctx.strokeStyle = palette === 'light' ? '#285a70' : '#a4d6e5';
        ctx.lineWidth = 1;
        ctx.lineCap = 'round';
        for (const wisp of wisps) {
          const phase = angle + wisp.phase;
          const offset = Math.round(4 * Math.sin(phase));
          ctx.globalAlpha = 0.44 + 0.16 * Math.cos(phase);
          ctx.beginPath();
          ctx.moveTo(center + wisp.left + offset, wisp.y + 0.5);
          ctx.lineTo(center + wisp.right + offset, wisp.y + 0.5);
          ctx.stroke();
        }
      },
    };
  },
};
