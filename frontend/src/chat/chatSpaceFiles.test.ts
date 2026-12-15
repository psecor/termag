import { describe, expect, it, vi } from 'vitest';
import { boxCantReach, boxTakesFiles, chatNeverUpMessage, keepChatFile, spaceAttachmentPath, spaceFileName, spaceUploadRefusal, waitForChatFile, type KeepChatFileDeps, type UploadProgress } from './chatSpaceFiles';
import { SPACE_ATTACHMENT_PATH_RE } from './chatTextFiles';

const NOW = new Date('2026-11-07T10:15:00.123Z');
const editor = { name: 'team-alpha', role: 'editor' as const, readOnly: false, usedBytes: 0, quotaBytes: 1_000_000_000 };
const file = (name: string, bytes = 10) => new File([new Uint8Array(bytes)], name);

const setupRefusal = Object.assign(new Error('still setting up'), { response: { status: 409, data: { code: 'setup', error: 'The project is still being set up' } } });

describe('waitForChatFile', () => {
  it('waits on the status check instead of resending the file while the chat comes up', async () => {
    let ready = 0;
    const put = vi.fn(async () => 'kept');
    const result = await waitForChatFile({
      ready: async () => { if (ready++ < 2) throw setupRefusal; },
      put, waiting: () => {}, delayMs: 0,
    });
    expect(result).toBe('kept');
    expect(put).toHaveBeenCalledTimes(1);
    expect(ready).toBe(3);
  });

  it('returns to the status check, not the file bytes, when an upload refuses while coming up', async () => {
    let puts = 0;
    const put = vi.fn(async () => { if (puts++ === 0) throw setupRefusal; return 'kept'; });
    await waitForChatFile({ ready: async () => {}, put, waiting: () => {}, delayMs: 0 });
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('sends the bytes once, only after the box itself reports ready, not on every status poll', async () => {
    // The status route can answer 200 from a stored transcript while the box is off: the box's own status is what
    // keeps the bytes home (Cursor on #2837).
    let polls = 0;
    const ready = vi.fn(async () => {});
    const put = vi.fn(async () => 'kept');
    await expect(waitForChatFile({
      ready, put, waiting: () => {}, delayMs: 0,
      up: () => polls++ < 2 ? false : true,
    })).resolves.toBe('kept');
    // Two polls saw the box down: neither asked the status route nor sent a byte.
    expect(ready).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('does not resend the bytes after an offline refusal until the box is affirmatively up', async () => {
    let polls = 0;
    let puts = 0;
    const put = vi.fn(async () => {
      if (puts++ === 0) throw Object.assign(new Error('box offline'), { response: { status: 503, data: { code: 'offline', error: 'box offline' } } });
      return 'kept';
    });
    await expect(waitForChatFile({
      ready: async () => {}, put, waiting: () => {}, delayMs: 0,
      // No word on the box for a while: the refused bytes must not go again on each poll.
      up: () => polls++ < 3 ? null : true,
    })).resolves.toBe('kept');
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('falls back to the upload when the readiness route is missing, instead of aborting it', async () => {
    // A server without GET …/chat/status answers 404. That probe failing says nothing about the put, which is the
    // real test (Cursor on #2837).
    const put = vi.fn(async () => 'kept');
    const noRoute = Object.assign(new Error('Not Found'), { response: { status: 404 } });
    await expect(waitForChatFile({
      ready: async () => { throw noRoute; }, put, waiting: () => {}, delayMs: 0,
    })).resolves.toBe('kept');
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('fails a setup that is already broken instead of retrying it as transient', async () => {
    const put = vi.fn(async () => 'kept');
    await expect(waitForChatFile({
      ready: async () => { throw setupRefusal; },
      put, waiting: () => {}, delayMs: 0,
      never: () => chatNeverUpMessage('failed', 'clone refused', null),
    })).rejects.toThrow(/setup failed: clone refused/);
    expect(put).not.toHaveBeenCalled();
  });

  it('says when a box is gone, and when one is quarantined', () => {
    expect(chatNeverUpMessage('none', null, 'failed')).toMatch(/box failed to launch/);
    expect(chatNeverUpMessage('none', null, 'quarantined')).toMatch(/quarantined/);
    expect(chatNeverUpMessage('cloning', null, 'ready')).toBeNull();
  });
});

describe('boxTakesFiles', () => {
  it('is true only for a ready box, and unknown while the list has no word on it', () => {
    expect(boxTakesFiles('ready')).toBe(true);
    expect(boxTakesFiles('starting')).toBe(false);
    expect(boxTakesFiles('stopped')).toBe(false);
    expect(boxTakesFiles('failed')).toBe(false);
    expect(boxTakesFiles(undefined)).toBeNull();
    expect(boxTakesFiles(null)).toBeNull();
  });
});

describe('spaceFileName', () => {
  it('keeps a plain name and makes any other one safe to name in a shell', () => {
    expect(spaceFileName('report.zip')).toBe('report.zip');
    expect(spaceFileName('My Report (final).xlsx')).toBe('My-Report-_final_.xlsx');
    expect(spaceFileName('../../etc/passwd')).toBe('passwd');
    expect(spaceFileName('..\\..\\boot.ini')).toBe('boot.ini');
    expect(spaceFileName('$(rm -rf ~);`x`.zip')).not.toMatch(/[$`;()~ ]/);
    expect(spaceFileName('.env')).toBe('env');
    expect(spaceFileName('-rf')).toBe('rf');
    expect(spaceFileName('..')).toBe('file');
    expect(spaceFileName('')).toBe('file');
    expect(spaceFileName(`${'a'.repeat(300)}.zip`)).toHaveLength(120);
  });
});

describe('spaceAttachmentPath', () => {
  it('puts each chat\'s files under attachments/<workstream id>/<stamp>-<tag>/<name>', () => {
    const path = spaceAttachmentPath('cmw5tufc2fk19yivzd2ra02pc', 'logs dump.zip', NOW, 'a1b2c3');
    expect(path).toBe('attachments/cmw5tufc2fk19yivzd2ra02pc/20261107T101500Z-a1b2c3/logs-dump.zip');
    expect(SPACE_ATTACHMENT_PATH_RE.exec(path)?.[1]).toBe('logs-dump.zip');
  });

  it('never leaves the chat\'s folder, whatever the names', () => {
    const path = spaceAttachmentPath('../x/..', '../../../secret', NOW, 'zzzzzz');
    expect(path).toBe('attachments/___x___/20261107T101500Z-zzzzzz/secret');
    expect(path.split('/').some(seg => seg === '..' || seg === '.' || seg === '')).toBe(false);
  });

  it('gives two files attached in the same second different folders', () => {
    const a = spaceAttachmentPath('ws', 'a.zip', NOW);
    const b = spaceAttachmentPath('ws', 'a.zip', NOW);
    expect(a).not.toBe(b);
    expect(SPACE_ATTACHMENT_PATH_RE.test(a) && SPACE_ATTACHMENT_PATH_RE.test(b)).toBe(true);
  });
});

describe('spaceUploadRefusal', () => {
  it('takes a file in a space the person may write, with room for it', () => {
    expect(spaceUploadRefusal(editor, 10)).toBeNull();
    expect(spaceUploadRefusal({ ...editor, role: 'owner' }, 10)).toBeNull();
    // An older list without roles: the orchestrator decides.
    expect(spaceUploadRefusal({ ...editor, role: undefined }, 10)).toBeNull();
  });

  it('says why not where the person only reads it, or it is full', () => {
    expect(spaceUploadRefusal({ ...editor, role: 'viewer' }, 10)).toBe('you can only read team-alpha');
    expect(spaceUploadRefusal({ ...editor, readOnly: true }, 10)).toBe('you can only read team-alpha');
    expect(spaceUploadRefusal({ ...editor, usedBytes: 999_999_995 }, 10)).toMatch(/^team-alpha is full/);
  });
});

function deps(over: Partial<KeepChatFileDeps> = {}): KeepChatFileDeps {
  return {
    space: editor,
    workstreamId: 'ws1',
    toSpace: vi.fn(async (_s, _p, f: File, onProgress: (n: number) => void) => { onProgress(f.size); }),
    toBox: vi.fn(async (f: File) => ({ path: `.termag-attachments/0123456789abcdef/${f.name}`, name: f.name, size: f.size })),
    origin: 'https://app.example',
    base: '/termag/',
    now: () => NOW,
    ...over,
  };
}

describe('keepChatFile', () => {
  it('waits for the space while the list is still loading', async () => {
    let land!: (s: typeof editor) => void;
    const d = deps({ space: new Promise(r => { land = r; }) });
    const kept = keepChatFile(file('logs.zip'), () => {}, () => {}, d);
    await Promise.resolve();
    expect(d.toSpace).not.toHaveBeenCalled();
    expect(d.toBox).not.toHaveBeenCalled();
    land(editor);
    expect((await kept).space).toBe('team-alpha');
    expect(d.toBox).not.toHaveBeenCalled();
  });

  it('puts the file in the chat\'s space, new only, and links it', async () => {
    const d = deps();
    const seen: UploadProgress[] = [];
    const kept = await keepChatFile(file('logs.zip'), () => {}, p => seen.push(p), d);
    expect(d.toBox).not.toHaveBeenCalled();
    const [space, path, , , , condition] = (d.toSpace as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(space).toBe('team-alpha');
    expect(path).toMatch(/^attachments\/ws1\/20261107T101500Z-[0-9a-z]{6}\/logs\.zip$/);
    expect(condition).toEqual({ ifNoneMatch: '*' });
    expect(kept).toEqual({ path, name: 'logs.zip', size: 10, space: 'team-alpha', url: `https://app.example/termag/files/team-alpha/${path}` });
    expect(seen).toEqual([{ sent: 0, space: 'team-alpha' }, { sent: 10, space: 'team-alpha' }]);
  });

  it('puts the file in the space when the chat\'s box reaches it', async () => {
    const d = deps({ boxReaches: vi.fn(async () => true) });
    const kept = await keepChatFile(file('logs.zip'), () => {}, () => {}, d);
    expect(d.boxReaches).toHaveBeenCalledWith('team-alpha');
    expect(d.toBox).not.toHaveBeenCalled();
    expect(kept.space).toBe('team-alpha');
    expect(kept.fellBack).toBeUndefined();
  });

  it('uses the Space quota for uploads larger than the box limit', async () => {
    const large = file('report.pdf', 20_000_001);
    const d = deps();
    expect((await keepChatFile(large, () => {}, () => {}, d)).space).toBe('team-alpha');
    const withoutSpace = deps({ space: null });
    await expect(keepChatFile(large, () => {}, () => {}, withoutSpace)).rejects.toThrow('file limit');
    expect(withoutSpace.toBox).not.toHaveBeenCalled();
  });

  it('keeps it in the box\'s checkout, saying why, when the chat\'s box does not reach the space', async () => {
    const progress: UploadProgress[] = [];
    const d = deps({ boxReaches: vi.fn(async () => false) });
    const kept = await keepChatFile(file('logs.zip'), () => {}, p => progress.push(p), d);
    expect(d.toSpace).not.toHaveBeenCalled();
    expect(kept).toEqual({ path: '.termag-attachments/0123456789abcdef/logs.zip', name: 'logs.zip', size: 10, fellBack: "team-alpha isn't shared with this chat's box" });
    expect(kept.fellBack).toBe(boxCantReach('team-alpha'));
    expect(progress).toEqual([]);
  });

  it('says both reasons when the box does not reach the space and the box upload fails', async () => {
    const d = deps({ boxReaches: async () => false, toBox: vi.fn(async () => { throw new Error('the box is gone'); }) });
    await expect(keepChatFile(file('logs.zip'), () => {}, () => {}, d)).rejects.toThrow("the box is gone (and team-alpha isn't shared with this chat's box)");
  });

  it('does not ask whether the box reaches a space when the chat has none', async () => {
    const d = deps({ space: null, boxReaches: vi.fn(async () => false) });
    await keepChatFile(file('logs.zip'), () => {}, () => {}, d);
    expect(d.boxReaches).not.toHaveBeenCalled();
    expect(d.toBox).toHaveBeenCalled();
  });

  it('keeps it on the box, as before, in a chat with no space', async () => {
    const d = deps({ space: null });
    const kept = await keepChatFile(file('logs.zip'), () => {}, () => {}, d);
    expect(d.toSpace).not.toHaveBeenCalled();
    expect(kept).toEqual({ path: '.termag-attachments/0123456789abcdef/logs.zip', name: 'logs.zip', size: 10 });
  });

  it('falls back to the box, saying why, where the person only reads the space', async () => {
    const viewer = { ...editor, role: 'viewer' as const };
    const d = deps({ space: viewer, current: vi.fn(async () => viewer) });
    const kept = await keepChatFile(file('logs.zip'), () => {}, () => {}, d);
    expect(d.current).toHaveBeenCalledWith('team-alpha');
    expect(d.toSpace).not.toHaveBeenCalled();
    expect(kept.space).toBeUndefined();
    expect(kept.fellBack).toBe('you can only read team-alpha');
  });

  it('asks for the space again where the list says it is full, and uses the room freed since', async () => {
    const d = deps({ space: { ...editor, usedBytes: 999_999_995 }, current: vi.fn(async () => ({ ...editor, usedBytes: 10 })) });
    const kept = await keepChatFile(file('logs.zip'), () => {}, () => {}, d);
    expect(d.current).toHaveBeenCalledWith('team-alpha');
    expect(d.toBox).not.toHaveBeenCalled();
    expect(kept.space).toBe('team-alpha');
  });

  it('takes the file where the person has been made an editor since the list loaded', async () => {
    const d = deps({ space: { ...editor, role: 'viewer' }, current: vi.fn(async () => editor) });
    expect((await keepChatFile(file('logs.zip'), () => {}, () => {}, d)).space).toBe('team-alpha');
    expect(d.toBox).not.toHaveBeenCalled();
  });

  it('keeps it on the box, with the fresh reason, where the space is still full', async () => {
    const d = deps({ space: { ...editor, usedBytes: 999_999_995 }, current: vi.fn(async () => ({ ...editor, usedBytes: 999_999_999 })) });
    const kept = await keepChatFile(file('logs.zip'), () => {}, () => {}, d);
    expect(d.toSpace).not.toHaveBeenCalled();
    expect(kept.fellBack).toMatch(/^team-alpha is full \(/);
  });

  it('does not ask again where the list already lets it in', async () => {
    const d = deps({ current: vi.fn(async () => editor) });
    await keepChatFile(file('logs.zip'), () => {}, () => {}, d);
    expect(d.current).not.toHaveBeenCalled();
  });

  it('tries the upload, and lets the orchestrator decide, where the space can\'t be asked again', async () => {
    const d = deps({ space: { ...editor, usedBytes: 999_999_995 }, current: vi.fn(async () => { throw new Error('offline'); }) });
    expect((await keepChatFile(file('logs.zip'), () => {}, () => {}, d)).space).toBe('team-alpha');
    expect(d.toSpace).toHaveBeenCalled();

    const refused = Object.assign(new Error('x'), { response: { status: 413, data: { error: 'Space quota exceeded' } } });
    const d2 = deps({ space: { ...editor, usedBytes: 999_999_995 }, toSpace: vi.fn(async () => { throw refused; }) });
    const kept = await keepChatFile(file('logs.zip'), () => {}, () => {}, d2);
    expect(kept.space).toBeUndefined();
    expect(kept.fellBack).toBe("team-alpha didn't take it: Space quota exceeded");
  });

  it('falls back to the box, saying why, when the orchestrator refuses the upload', async () => {
    const refused = Object.assign(new Error('Request failed with status code 413'), { response: { status: 413, data: { error: 'Space quota exceeded' } } });
    const seen: UploadProgress[] = [];
    const d = deps({ toSpace: vi.fn(async () => { throw refused; }) });
    const kept = await keepChatFile(file('logs.zip'), () => {}, p => seen.push(p), d);
    expect(kept.path).toBe('.termag-attachments/0123456789abcdef/logs.zip');
    expect(kept.fellBack).toBe("team-alpha didn't take it: Space quota exceeded");
    // The chip goes back to "uploading…" to the box.
    expect(seen.at(-1)).toEqual({ sent: 0, space: null });
  });

  it('says both when the box fails too', async () => {
    const d = deps({
      toSpace: vi.fn(async () => { throw Object.assign(new Error('x'), { response: { status: 403, data: {} } }); }),
      toBox: vi.fn(async () => { throw new Error('the box is gone'); }),
    });
    await expect(keepChatFile(file('logs.zip'), () => {}, () => {}, d)).rejects.toThrow("the box is gone (and team-alpha didn't take it: you can't write there)");
  });
});
