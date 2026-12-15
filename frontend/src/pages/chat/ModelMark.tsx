// A model maker's mark (chat/modelMark.ts) on a session card,
// in its brand colour: under its own project's
// head, the card's icon, alone in the icon's slot; elsewhere, beside the
// model's muted name in Standard's second line. Hand-rolled: LaunchPad has no
// brand marks.
//
// The makers' own marks, where they can be used cleanly
// ("Model marks"): Claude, Cursor, DeepSeek, Kimi,
// Qwen and GLM (Z.ai). Each path is vendored unmodified from Simple Icons
// 16.37.0 (https://simpleicons.org, CC0-1.0 for the SVG data; each mark is still
// its owner's trademark, shown only to say which model a session runs on). None
// of them carries a licence of its own there, and none of their brands
// publishes terms against that use; Kimi's (Moonshot AI's branding guide) and
// Cursor's (cursor.com/brand) offer the marks for download.
//
// The rest stay stand-ins, and why:
// - Gemini: Google's brand terms need a granted permission request for any
//   use of its logos (about.google brand-resource-center).
// - Llama: Meta's trademarks "may only be used as provided in these
//   guidelines or with Meta's permission"; a model badge isn't among them.
// - Codex (OpenAI), Devin, Fireworks: not in Simple Icons, and no cleanly
//   licensed source for their marks.
// Marks drawn in black or near-black by their brand (Cursor, Kimi, Z.ai), and the
// Codex stand-in, take the text colour, so they read in light and dark alike,
// with nothing behind them.
import React from 'react';
import type { ModelMaker } from '../../chat/modelMark';

/** Simple Icons' paths, on its 24 px grid. */
const PATHS = {
  claude: 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z',
  cursor: 'M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23',
  deepseek: 'M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45',
  kimi: 'M21.765.351C22.998.351 24 1.353 24 2.586S22.998 4.82 21.765 4.82h-1.974c-.15 0-.26-.12-.26-.26V2.586A2.237 2.237 0 0 1 21.765.35M9.41 13.388l8.447-8.377c.16-.16.07-.471-.14-.471h-4.55s-.1.02-.14.06l-9.099 9.029c-.14.14-.35.02-.35-.21V4.81c0-.15-.1-.27-.221-.27H.22c-.12 0-.22.12-.22.27v18.57c0 .15.1.27.22.27h3.137c.12 0 .22-.12.22-.27v-3.79c0-.08.03-.16.08-.21l2.826-2.796c.07-.07.16-.08.241-.03l7.546 5.551a8.9 8.9 0 0 0 4.018 1.493c.12.01.23-.11.23-.27V19.76c0-.14-.08-.25-.19-.26a5.8 5.8 0 0 1-2.355-.942l-6.533-4.73c-.14-.09-.15-.32-.03-.441',
  qwen: 'M23.919 14.545 20.817 9.17l1.47-2.544a.56.56 0 0 0 0-.566l-1.633-2.83a.57.57 0 0 0-.49-.283h-6.207L12.487.402a.57.57 0 0 0-.49-.284H8.732a.56.56 0 0 0-.49.284L5.139 5.775h-2.94a.56.56 0 0 0-.49.284L.077 8.887a.56.56 0 0 0 0 .567L3.18 14.83l-1.47 2.545a.56.56 0 0 0 0 .566l1.634 2.83a.57.57 0 0 0 .49.283h6.205l1.47 2.545a.57.57 0 0 0 .49.284h3.266a.57.57 0 0 0 .49-.284l3.104-5.375h2.94a.57.57 0 0 0 .49-.283l1.634-2.828a.55.55 0 0 0-.004-.568M8.733.686l1.634 2.828-1.634 2.828H21.8L20.164 9.17H7.425L5.63 6.06Zm1.306 19.801-6.205-.002 1.634-2.83h3.265L2.201 6.344h3.267q3.182 5.517 6.367 11.032zm10.124-5.66L18.53 12l-6.532 11.315-1.634-2.83c2.129-3.673 4.25-7.351 6.373-11.028h3.592l3.102 5.374z',
  glm: 'M12.606 1.806l-1.677 2.388c-0.258 0.374-0.697 0.606-1.161 0.606h-9.162V1.794C0.594 1.806 12.606 1.806 12.606 1.806zM24 1.806L9.6 22.206 0 22.206 14.4 1.806zM11.394 22.206l1.69-2.4c0.258-0.374 0.697-0.606 1.161-0.606h9.149v3.006H11.394z',
} as const;

const real = (d: string, fill: string) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" data-mark="real"><path d={d} fill={fill} /></svg>
);

const tile = (bg: string, fg: string, letter: string) => (
  <svg viewBox="0 0 16 16" aria-hidden="true" data-mark="stand-in">
    <rect x="1" y="1" width="14" height="14" rx="3.5" fill={bg} />
    <text x="8" y="11.6" textAnchor="middle" fontSize="9.5" fontWeight="700" fill={fg} fontFamily="var(--font-ui)">{letter}</text>
  </svg>
);

const codex = (stroke: string) => (
  <svg viewBox="0 0 16 16" aria-hidden="true" data-mark="stand-in" fill="none" stroke={stroke} strokeWidth="1.6">
    <path d="M8 1.8 13.4 4.9v6.2L8 14.2 2.6 11.1V4.9z" /><path d="M8 5.2v5.6M5.6 6.6l4.8 2.8M10.4 6.6 5.6 9.4" strokeLinecap="round" />
  </svg>
);

/** In the makers' colours, wherever the mark is drawn. */
const MARKS: Record<ModelMaker, React.ReactNode> = {
  claude: real(PATHS.claude, '#D97757'),
  kimi: real(PATHS.kimi, 'var(--text-primary)'),
  glm: real(PATHS.glm, 'var(--text-primary)'),
  deepseek: real(PATHS.deepseek, '#5786FE'),
  qwen: real(PATHS.qwen, '#6950EF'),
  cursor: real(PATHS.cursor, 'var(--text-primary)'),
  // Stand-ins (see above).
  llama: tile('#0866ff', '#fff', 'L'),
  fireworks: tile('#6720ff', '#fff', 'F'),
  codex: codex('var(--text-primary)'),
  devin: tile('#0d9488', '#fff', 'D'),
  gemini: tile('#4285f4', '#fff', 'G'),
  other: tile('#5b6168', '#fff', 'A'),
};

/**
 * A card's icon under its own project's head (sessionCard.css .sc-model-icon), where the project's icon would only
 * repeat the head's: the model's mark in its colours, alone in the project icon's 15 px slot (no tile).
 * Its tooltip names it as the model ("Model: Claude"). It's aria-hidden, as the project icon is, so the card's own
 * words carry the model for a screen reader (modelWords).
 */
export function ModelIcon({ maker, label }: { maker: ModelMaker; label: string }) {
  return <span className="sc-model-icon" data-tip={`Model: ${label}`} data-maker={maker} aria-hidden="true">{MARKS[maker]}</span>;
}

/**
 * The model, named, at the end of Standard's second line (sessionCard.css .sc-model): where the card keeps its
 * project's icon (Group by Status or Space, Needs you, Pinned, the bottom row's sections, Archived): its mark in its
 * brand colour, as on the icon, and the word muted, so a word, not a colour, says what it is. The line is
 * aria-hidden; the card's own words carry the model (modelWords).
 */
export function ModelName({ maker, label }: { maker: ModelMaker; label: string }) {
  return <span className="sc-model" data-tip={`Model: ${label}`} data-maker={maker}>{MARKS[maker]}{label}</span>;
}

/** What a card says of its model to a screen reader, after its status: ", runs on Claude". */
export const modelWords = (label: string): string => `, runs on ${label}`;
