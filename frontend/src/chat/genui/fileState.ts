// A view-only surface's state when its file changes (
// "Live"): the updates that carry the file's new values into the store and
// leave everything else (what the person typed or picked) as it is.
//
// Not json-render's StateProvider initialState diff, which compares leaves by
// identity (a list the file did not change is a new array on every read, so
// the person's choices in a CheckboxGroup bound to it would be put back) and
// builds paths from raw keys (a key with "/" becomes a nested path). Here each
// key is escaped as a JSON pointer segment and leaves are compared by value.

const plain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** A key as one JSON pointer segment (RFC 6901). */
export const pointerSegment = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');

/**
 * Every leaf of the state (a list is one leaf) at its JSON pointer, and the
 * pointer of every plain object on the way (`nodes`).
 */
function leaves(state: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}, nodes = new Set<string>(), depth = 0) {
  for (const [key, value] of Object.entries(state)) {
    const path = `${prefix}/${pointerSegment(key)}`;
    if (plain(value) && depth < 32) { nodes.add(path); leaves(value, path, out, nodes, depth + 1); }
    else out[path] = value;
  }
  return { out, nodes };
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * The store updates for a file whose state went from `before` to `after`: each
 * path whose value in the file changed, set to the new value, and each path
 * the file no longer has, set to undefined; an object the file adds is set to
 * an empty one ahead of its leaves, unless the store (`current`) already holds
 * one there that only the viewer's input made. A dropped path is cleared at the
 * outermost object the file dropped with it, so no empty object stays behind
 * for a visibility condition or a binding on it to see. A path whose value in
 * the file is the same is left out, so the person's own value there stays.
 */
export function fileStateChanges(
  before: Record<string, unknown>, after: Record<string, unknown>, current: (path: string) => unknown = () => undefined,
): Record<string, unknown> {
  const { out: was, nodes: wasNodes } = leaves(before);
  const { out: now, nodes: nowNodes } = leaves(after);
  const updates: Record<string, unknown> = {};
  const gone = (path: string) => !(path in now) && !nowNodes.has(path);
  // The outermost object above `path` the file dropped (or `path` itself);
  // null when an object above it became a value, which its own update sets.
  const cleared = (path: string): string | null => {
    let at = '';
    for (const segment of path.split('/').slice(1, -1)) {
      at += `/${segment}`;
      if (at in now) return null;
      if (wasNodes.has(at) && gone(at)) return at;
    }
    return path;
  };
  // Removals first: what an object replaces is gone before the object is set.
  for (const path of Object.keys(was)) {
    if (path in now || nowNodes.has(path)) continue;
    const at = cleared(path);
    if (at !== null) updates[at] = undefined;
  }
  // An empty object the file dropped has no leaves, so the loop above never sees it.
  for (const path of wasNodes) if (gone(path) && cleared(path) === path) updates[path] = undefined;
  // An object the file adds (or puts where a value was) is set, empty, before its leaves: an
  // empty one has no leaves to create it, and a leaf under a numeric key would make an array.
  // Not where the store already holds an object the file never had a value at (the viewer's
  // input under it made it), unless an object above it is being set afresh: that input stays.
  const fresh = new Set<string>();
  for (const path of nowNodes) {
    if (wasNodes.has(path)) continue;
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (!(path in was) && !fresh.has(parent) && plain(current(path))) continue;
    fresh.add(path);
    updates[path] = {};
  }
  for (const path of Object.keys(now)) if (!(path in was) || !same(was[path], now[path])) updates[path] = now[path];
  return updates;
}

type Element = {
  type: string;
  props?: Record<string, unknown>;
  children?: string[];
  slots?: Record<string, string[]>;
};
/** The part of a spec the choice cleanup reads. */
export type Tree = { root: string; elements: Record<string, Element> };

/** The elements the root reaches through children and slots; the renderer draws no others. */
function reachable({ root, elements }: Tree): Element[] {
  const out: Element[] = [];
  const seen = new Set<string>();
  const queue = [root];
  while (queue.length) {
    const key = queue.shift()!;
    const el = elements[key];
    if (seen.has(key) || !el) continue;
    seen.add(key);
    out.push(el);
    queue.push(...(el.children ?? []), ...Object.values(el.slots ?? {}).flat());
  }
  return out;
}

/** Every state path a value binds with `$bindState`, at any depth. */
function boundPaths(value: unknown, out: string[] = [], depth = 0): string[] {
  if (value === null || typeof value !== 'object' || depth > 16) return out;
  if (Array.isArray(value)) { for (const v of value) boundPaths(v, out, depth + 1); return out; }
  for (const [k, v] of Object.entries(value)) {
    if (k === '$bindState' && typeof v === 'string') out.push(v);
    else boundPaths(v, out, depth + 1);
  }
  return out;
}

type Offered = { options: Set<string>; opaque: boolean };

/**
 * What the drawn elements offer for each state path they bind with
 * `$bindState`. A CheckboxGroup whose `value` is that binding and whose
 * options are a literal list adds its option values, every such group on a path
 * counted together (two groups splitting one list, Americas and Europe, each
 * show part of it). Any other element that binds the path, a group whose
 * options come from state, or an option whose value is an expression, makes it `opaque`: what it offers is not known here.
 */
export function offeredChoices(tree: Tree): Map<string, Offered> {
  const out = new Map<string, Offered>();
  for (const el of reachable(tree)) {
    const own = (el.props?.value as { $bindState?: unknown } | undefined)?.$bindState;
    const literal = el.type === 'CheckboxGroup' && typeof own === 'string' && Array.isArray(el.props?.options);
    for (const path of boundPaths(el.props)) {
      const entry = out.get(path) ?? { options: new Set<string>(), opaque: false };
      out.set(path, entry);
      if (literal && path === own) {
        for (const o of el.props!.options as unknown[]) {
          const value = (o as { value?: unknown } | null)?.value;
          if (typeof value === 'string') entry.options.add(value);
          else entry.opaque = true; // an expression ($state, $template): what it offers is not known here
        }
      } else entry.opaque = true;
    }
  }
  return out;
}

/** Whether the file's own state changes `path`, or an object above or below it. */
const touched = (updates: Record<string, unknown>, path: string) =>
  Object.keys(updates).some(u => u === path || path.startsWith(`${u}/`) || u.startsWith(`${path}/`));

/**
 * For a file whose CheckboxGroup options changed: the bound lists with each
 * choice whose option the file removed taken out, so the state never holds a
 * choice nobody can see or clear. A removal is an option the old file offered
 * on a path and the new one offers on none of its groups. A path is left alone
 * when anything else binds it (a list, another control, options from state),
 * when no group binds it any more, and when the file's own state changes it or
 * an object above or below it (`fileUpdates`): the file's value stands.
 */
export function droppedChoices(
  before: Tree, after: Tree, current: (path: string) => unknown, fileUpdates: Record<string, unknown>,
): Record<string, unknown> {
  const was = offeredChoices(before);
  const now = offeredChoices(after);
  const updates: Record<string, unknown> = {};
  for (const [path, offered] of was) {
    const kept = now.get(path);
    if (!kept || offered.opaque || kept.opaque || touched(fileUpdates, path)) continue;
    const removed = [...offered.options].filter(v => !kept.options.has(v));
    const value = current(path);
    if (!removed.length || !Array.isArray(value)) continue;
    const next = value.filter(v => !removed.includes(v as string));
    if (next.length !== value.length) updates[path] = next;
  }
  return updates;
}
