// @vitest-environment jsdom
// Project files' line naming where the project's earlier sessions keep their files: milestone 8 moved
// nothing into Project files, so those files are among Other spaces, and each name opens its space in place.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EarlierFiles, EarlierSpaceBar } from './FilesTool';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let picked: string[];

const render = (names: string[]) => act(() => { root.render(<EarlierFiles names={names} onPick={n => { picked.push(n); }} />); });
const line = () => host.querySelector('.ft-earlier')?.textContent;
const links = () => [...host.querySelectorAll<HTMLElement>('.ft-earlier-link')];

beforeEach(() => {
  picked = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
});

describe('EarlierFiles', () => {
  it('names one place, and picking it explores it', async () => {
    render(['termag-general']);
    expect(line()).toBe("Files from this project's earlier sessions are in termag-general, under Other spaces.");
    await act(async () => { links()[0].click(); });
    expect(picked).toEqual(['termag-general']);
  });

  it('names two with "and", and past three counts the rest', () => {
    render(['termag-general', 'termag-slack-dev']);
    expect(line()).toBe("Files from this project's earlier sessions are in termag-general and termag-slack-dev, under Other spaces.");
    render(['a-one', 'b-two', 'c-three', 'd-four', 'e-five']);
    expect(line()).toBe("Files from this project's earlier sessions are in a-one, b-two, c-three and 2 more, under Other spaces.");
    expect(links().map(l => l.textContent)).toEqual(['a-one', 'b-two', 'c-three']);
  });
});

describe('EarlierSpaceBar', () => {
  let used: number;
  beforeEach(() => { used = 0; });
  const bar = (o: { back?: boolean; owned: boolean; settingUp?: boolean }) => act(() => {
    root.render(<EarlierSpaceBar project="termag" space="termag-general" back={o.back ?? false} owned={o.owned}
      onUse={o.settingUp ? undefined : () => { used++; }} />);
  });
  const button = () => host.querySelector<HTMLButtonElement>('.ft-earlier-action');

  it('says what the place is and offers Use as Project files on one the person owns', async () => {
    bar({ owned: true });
    expect(host.querySelector('.ft-earlier')?.textContent).toBe("Where termag's earlier sessions kept their files.");
    expect(button()?.textContent).toBe('Use as Project files…');
    await act(async () => { button()!.click(); });
    expect(used).toBe(1);
  });

  it("says only the owner can, with no button, on one the person doesn't own", () => {
    bar({ owned: false });
    expect(host.querySelector('.ft-earlier')?.textContent).toBe("Where termag's earlier sessions kept their files. Only termag-general's owner can make it Project files.");
    expect(button()).toBeNull();
  });

  it("offers nothing to use while the project's Project files are still being set up (Bugbot, #1946)", () => {
    bar({ owned: true, settingUp: true });
    expect(host.querySelector('.ft-earlier')?.textContent).toBe("Where termag's earlier sessions kept their files.");
    expect(button()).toBeNull();
  });

  it('offers Switch back on the Project files a switch replaced', () => {
    bar({ owned: true, back: true });
    expect(host.querySelector('.ft-earlier')?.textContent).toBe("termag's Project files until you switched.");
    expect(button()?.textContent).toBe('Switch back…');
  });
});
