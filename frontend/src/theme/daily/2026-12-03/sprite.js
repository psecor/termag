// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.6,
  fps: 20,
  create() {
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        elapsed = (elapsed + dt) % 7200;
        ctx.strokeStyle = palette === 'light' ? '#9a3915' : '#ff9a63';
        ctx.lineCap = 'round';
        for (let tube = -1; tube <= 1; tube++) {
          const x = Math.round(width / 2) + tube * 16;
          const strength = 0.83 + 0.12 * Math.cos((elapsed / 7200 + tube / 6) * Math.PI * 2);
          ctx.beginPath();
          ctx.moveTo(x - 5, 4);
          ctx.lineTo(x - 5, 5);
          ctx.quadraticCurveTo(x - 5, 9, x, 9);
          ctx.quadraticCurveTo(x + 5, 9, x + 5, 5);
          ctx.lineTo(x + 5, 4);
          ctx.globalAlpha = strength * 0.24;
          ctx.lineWidth = 4;
          ctx.stroke();
          ctx.globalAlpha = strength;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      },
    };
  },
};
