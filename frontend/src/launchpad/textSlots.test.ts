// A LaunchPad <Text> under a component that names its text slots must use one
// of those slots, or React Aria throws while rendering ("Invalid slot
// "description". Valid slot names are "subtitle"." or "A slot prop is
// required."), and the page drops to AppErrorBoundary. LaunchPad's Dialog
// takes only slot="subtitle", so a description Text in a dialog's body throws:
// the archive dialog did, for a project with a Lab checkout. This reads every
// component's own JSX and checks each Text against its nearest ancestor that
// sets those slots. It sees one file at a time, so a Text in a child component
// isn't checked against where that component is rendered.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..');
/** No slot prop: React Aria's DEFAULT_SLOT. */
const NONE = '(none)';
const FIELD = ['description', 'errorMessage'];
/**
 * The text slots each component gives its children (react-aria-components 1.22
 * and LaunchPad 0.25). null: it resets the text context, so nothing above it
 * applies (a ListBox's own items, a Popover's content).
 */
const SLOTS: Record<string, string[] | null> = {
  Dialog: ['subtitle'],
  Alert: [NONE, 'subtitle'],
  ListBoxItem: [NONE, 'label', 'description'],
  MenuItem: [NONE, 'label', 'description'],
  GridListItem: [NONE, 'description'],
  Toast: [NONE, 'title', 'description'],
  Radio: ['description'],
  ...Object.fromEntries(['TextField', 'SearchField', 'NumberField', 'Select', 'ComboBox', 'DatePicker', 'DateRangePicker', 'DateField',
    'TimeField', 'Checkbox', 'CheckboxGroup', 'Switch', 'RadioGroup', 'TagGroup'].map(name => [name, FIELD])),
  ListBox: null,
  Popover: null,
};

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.tsx') && !name.includes('.test.') ? [path] : [];
  });
}

const tagOf = (node: ts.Node) =>
  ts.isJsxElement(node) ? node.openingElement.tagName.getText()
    : ts.isJsxSelfClosingElement(node) ? node.tagName.getText() : null;

/** "file:line <Text slot> under <Owner> (allows …)" for each Text whose owner doesn't take its slot. */
function misplacedTexts(file: string, text: string): string[] {
  if (!/import[^;]*\bText\b[^;]*from '(@launchpad-ui\/components|react-aria-components)'/s.test(text)) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (node: ts.Node, owners: string[]) => {
    const tag = tagOf(node);
    if (tag === 'Text') {
      const attrs = ts.isJsxElement(node) ? node.openingElement.attributes : (node as ts.JsxSelfClosingElement).attributes;
      const prop = attrs.properties.find(p => ts.isJsxAttribute(p) && p.name.getText() === 'slot') as ts.JsxAttribute | undefined;
      const slot = !prop ? NONE : prop.initializer && ts.isStringLiteral(prop.initializer) ? prop.initializer.text : null;
      const owner = owners[owners.length - 1];
      const allowed = owner ? SLOTS[owner] : null;
      if (slot !== null && allowed && !allowed.includes(slot)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        out.push(`${relative(SRC, file)}:${line} <Text slot=${slot}> under <${owner}> (allows ${allowed.join(', ')})`);
      }
    }
    const next = tag && tag in SLOTS ? [...owners, tag] : owners;
    ts.forEachChild(node, child => visit(child, next));
  };
  visit(sf, []);
  return out;
}

describe('LaunchPad Text slots', () => {
  it('finds a description Text in a Dialog, and lets one in a ListBoxItem be', () => {
    const imports = "import { Dialog, ListBox, ListBoxItem, Text } from '@launchpad-ui/components';\n";
    expect(misplacedTexts(join(SRC, 'x.tsx'), `${imports}const A = () => <Dialog><Text slot="description">a</Text><Text>b</Text></Dialog>;`))
      .toEqual(['x.tsx:2 <Text slot=description> under <Dialog> (allows subtitle)', 'x.tsx:2 <Text slot=(none)> under <Dialog> (allows subtitle)']);
    expect(misplacedTexts(join(SRC, 'x.tsx'),
      `${imports}const A = () => <Dialog><Text slot="subtitle">a</Text><ListBox><ListBoxItem><Text slot="label">b</Text></ListBoxItem></ListBox></Dialog>;`))
      .toEqual([]);
  });

  it('every Text in the app uses a slot its parent takes', () => {
    expect(sources(SRC).flatMap(file => misplacedTexts(file, readFileSync(file, 'utf8')))).toEqual([]);
  });
});
