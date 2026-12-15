# Agent avatars

One avatar interface for agents, built so the look can change or be
dropped without touching the screens that show it.

- **Screens** import from `avatar` (`index.ts`) only: `<AgentAvatar identity
  state size still? />`, `<AvatarConfigProvider renderer motion? />` and the
  types. `boundary.test.ts` fails if anything outside this directory imports a
  file inside it other than `index.ts`.
- **`<AgentAvatar>`** owns the accessible label (`"Kit, needs you"`), the size
  and the motion decision (`reduced` under the OS preference or the config's
  `motion`), and draws through the renderer the config names.
- **Renderers** are entries in `registry.ts`: an id and a `load()`. The default
  (`monogram`) loads synchronously; any other one belongs behind a dynamic
  `import()` so a page that doesn't pick it never downloads it. While one
  loads, if it fails, or if its `supported()` says this browser can't draw it,
  the default shows instead.
- **Stills.** `avatarStill(props, rendererId?)` gives a data: URI for places a
  component can't go (a notification icon): the renderer's own still when it
  can draw here, else the monogram's SVG, which needs no canvas or WebGL.
- **Looks are data.** A renderer keeps its colours, parts and motion in a
  `data.ts` table and maps an identity onto it with `seed.ts`, so the same
  name (or `identity.seed`) always gets the same avatar.

## The 3D heads (`astro3d/`)

The approved long-lived agent heads, as data:

- `data.ts`: colours, parts (each list's order is the shader's branch index:
  append, never reorder), templates, the five states' rig, and every motion as
  a `MotionTerm` (a channel, a shape, a period, an amount). Retime, recolour,
  reweight or re-template a head here.
- `seed.ts`: `SEED_DRAWS`, the designer's draw order and weights, so a name
  keeps the head it has on the approved plan page.
- `motion.ts`: plays the terms into a pose, and says how often a head may
  redraw. A still head (reduced motion, or `still`) has one pose at every
  moment and asks for no frames.

- `renderer.ts`: one WebGL2 context per page renders every head into a shared
  atlas and copies each to its own canvas. Off-screen heads never draw; each
  redraws only as often as `frameRate` allows; still heads draw once.
- `shader.ts` and `uniforms.ts`: the ray-marcher, and the packing of a config
  and a pose into its uniforms.

The shapes themselves (a helmet, an antenna) are signed distance functions in
the shader, chosen by those indexes; a brand-new shape is a shader change.
`registry.ts` reaches all of this through one dynamic `import()`, so it is its
own chunk (`boundary.test.ts` keeps it that way).

## The renderer contract

A renderer's `Component` gets `AvatarRenderProps` and draws into the box
`<AgentAvatar>` gives it. It must:

- be `aria-hidden` (the wrapper carries the label);
- put `data-avatar-look` (a stable key for the seeded look),
  `data-avatar-state` and `data-avatar-animating` on its root element;
- request no animation frames and run no CSS animation when `motion` is
  `reduced` or `still` is set;
- clean up everything it started on unmount.

`contract.test.tsx` runs these checks against every renderer; add a new one to
its list.
