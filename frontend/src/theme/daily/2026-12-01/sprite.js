// @ts-check

/** @type {import('../types').DailySprite} */
export default {
  opacity: 0.6,
  fps: 24,
  create() {
    let elapsed = 0;
    return {
      draw({ ctx, width, palette, dt }) {
        if (width < 1200) return;

        elapsed = (elapsed + dt) % 12000;
        const phase = elapsed / 12000 * 2 * Math.PI;
        const x = Math.round(width / 2) - 21 + 25 * Math.sin(phase);
        const body = palette === 'light' ? '#7d3d19' : '#f6b978';
        const windows = palette === 'light' ? '#ffffff' : '#21262d';

        ctx.fillStyle = body;
        ctx.fillRect(x + 20, 6, 3, 1);
        for (let car = 0; car < 2; car++) {
          const left = x + 23 * car;
          ctx.fillStyle = body;
          ctx.fillRect(left + 2, 2, 16, 1);
          ctx.fillRect(left, 3, 20, 5);
          ctx.fillRect(left + 4, 8, 3, 1);
          ctx.fillRect(left + 13, 8, 3, 1);
          ctx.fillStyle = windows;
          for (let pane = 0; pane < 4; pane++) {
            ctx.fillRect(left + 2 + 4 * pane, 4, 3, 2);
          }
        }
      },
    };
  },
};
