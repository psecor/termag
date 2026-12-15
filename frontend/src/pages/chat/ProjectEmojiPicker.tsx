import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Dialog, Heading, Input, Modal, ModalOverlay, SearchField } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { userProjectsApi, type ProjectIconCandidate } from '../../services/api';
import { EMOJI_CATEGORIES, loadEmoji, matchesEmoji, type EmojiEntry } from './projectEmoji';

function CustomImage({ name }: { name: string }) {
  const [src, setSrc] = useState('');
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      observer.disconnect();
      userProjectsApi.emojiImage(name).then(r => { if (active) setSrc(r.src); }).catch(() => {});
    });
    if (ref.current) observer.observe(ref.current);
    return () => { active = false; observer.disconnect(); };
  }, [name]);
  return <span ref={ref}>{src ? <img src={src} alt="" width={24} height={24} /> : <span aria-hidden="true">◇</span>}</span>;
}

export function ProjectEmojiPicker({ onClose, onPick, onCustom }: {
  onClose: () => void; onPick: (emoji: string) => void; onCustom: (icon: ProjectIconCandidate) => void;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const [zIndex, setZIndex] = useState<number>();
  useLayoutEffect(() => {
    let layer = Number(getComputedStyle(overlay.current!).zIndex) || 0;
    // Popovers have an inline React Aria layer, independent of LaunchPad's modal token.
    for (let node = anchor.current?.parentElement; node; node = node.parentElement) {
      layer = Math.max(layer, Number(getComputedStyle(node).zIndex) || 0);
    }
    setZIndex(layer + 1);
  }, []);
  const [entries, setEntries] = useState<EmojiEntry[] | null>(null);
  const [custom, setCustom] = useState<Array<{ name: string; aliases: string[] }>>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    loadEmoji().then(e => { if (active) setEntries(e); }).catch(() => { if (active) setError('Could not load standard emoji. Close and try again.'); });
    userProjectsApi.emoji().then(e => { if (active) setCustom(e); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const visible = entries?.filter(e => matchesEmoji(e, query)) ?? [];
  const workspace = custom.filter(e => matchesEmoji({ char: '', short_names: [e.name, ...e.aliases], name: e.name, category: '', sort_order: 0 }, query));
  async function chooseCustom(name: string) {
    setBusy(true); setError('');
    try { onCustom(await userProjectsApi.importEmoji(name)); onClose(); }
    catch (err) { setError((err as { response?: { data?: { error?: string } } }).response?.data?.error ?? 'Could not import workspace emoji'); }
    finally { setBusy(false); }
  }
  return <><span ref={anchor} hidden /><ModalOverlay ref={overlay} style={{ zIndex }} className={`${LP_THEME} pi-emoji-overlay`} isOpen onOpenChange={open => { if (!open && !busy) onClose(); }} isDismissable={!busy}>
    <Modal><Dialog aria-label="Choose emoji" className="pi-emoji-dialog">
      <Heading slot="title">Choose emoji</Heading>
      <SearchField aria-label="Search emoji" value={query} onChange={setQuery} autoFocus><Input placeholder="Search names or :shortcodes:" /></SearchField>
      {error && <p role="alert">{error}</p>}
      {!entries && !error && <p role="status">Loading emoji…</p>}
      <div className="pi-emoji-scroll">
        {EMOJI_CATEGORIES.map(category => {
          const rows = visible.filter(e => e.category === category);
          return rows.length ? <section key={category} aria-label={category}><h3>{category}</h3><div className="pi-emoji-grid">
            {rows.map(e => <Button key={e.char} aria-label={`:${e.short_names[0]}:`} isDisabled={busy}
              onPress={() => { onPick(e.char); onClose(); }}><span className="pi-native-emoji">{e.char}</span></Button>)}
          </div></section> : null;
        })}
        {workspace.length > 0 && <section aria-label="the flag source"><h3>the flag source</h3><div className="pi-emoji-grid">
          {workspace.map(e => <Button key={e.name} aria-label={`:${e.name}:`} isDisabled={busy}
            onPress={() => { void chooseCustom(e.name); }}><CustomImage name={e.name} /></Button>)}
        </div></section>}
        {entries && !visible.length && !workspace.length && <p>No emoji found</p>}
      </div>
      <Button onPress={onClose} isDisabled={busy}>Cancel</Button>
    </Dialog></Modal>
  </ModalOverlay></>;
}
