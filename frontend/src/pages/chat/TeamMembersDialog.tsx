// A project's Members (T9 team projects), from its ⋯ menu and Project settings, under agent-processes-enabled: who is
// in it and at what role, add someone by email (a person termag knows joins at once; anyone else gets a team-project
// invite, listed until they first sign in), change a role, remove someone, Leave, and your own name for the project.
// A personal project offers Make team project…, which brings its Project files' other people in (or not, each one
// picked); a team project's last member, if they made it, can make it personal again. Every change goes through
// /api/user-projects/:id/members (services/api.ts teamProjectsApi), and who may do what is chat/teamProjects.ts.
// All LaunchPad: Modal, Dialog, Heading, TextField, Select, Checkbox, Button, Alert.
import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, AlertText, Button, ButtonGroup, Checkbox, Dialog, Heading, IconButton, Input, Label, ListBox, ListBoxItem, Modal,
  ModalOverlay, Popover, ProgressBar, Select, SelectValue, Text, TextField,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { teamProjectsApi, type TeamMember, type TeamMembersView } from '../../services/api';
import { useAuth } from '../../contexts/AuthContext';
import { initials } from '../../chat/spaceShare';
import { PersonAvatar } from '../../components/PersonAvatar';
import { addedNote, memberAbilities, TEAM_ROLE_HINT, TEAM_ROLE_LABEL } from '../../chat/teamProjects';
import { SPACE_ROLES, type SpaceRole } from '../../utils/spaces';
import { useProjectsDataIfAny, type OwnProject } from './simpleData';
import './projectSettings.css';
import './teamMembers.css';


const errorText = (err: unknown, fallback: string) => {
  const e = (err as { response?: { data?: { error?: unknown } } })?.response?.data?.error;
  return typeof e === 'string' && e ? e : fallback;
};

/** A role picker: LaunchPad's Select, with what each role may do under its name. */
function RolePicker({ label, value, onChange, isDisabled }: { label: string; value: SpaceRole; onChange: (r: SpaceRole) => void; isDisabled?: boolean }) {
  return (
    <Select aria-label={label} className="chat-tm-role" selectedKey={value} isDisabled={isDisabled}
      onSelectionChange={key => { if (key != null && key !== value) onChange(key as SpaceRole); }}>
      <Button size="small" variant="minimal" className="chat-tm-role-button">
        <SelectValue />
        <Icon name="chevron-down" size="small" aria-hidden="true" />
      </Button>
      <Popover className={LP_THEME}>
        <ListBox>
          {SPACE_ROLES.map(r => (
            <ListBoxItem key={r} id={r} textValue={TEAM_ROLE_LABEL[r]}>
              <Text slot="label">{TEAM_ROLE_LABEL[r]}</Text>
              <Text slot="description">{TEAM_ROLE_HINT[r]}</Text>
            </ListBoxItem>
          ))}
        </ListBox>
      </Popover>
    </Select>
  );
}

type Confirm =
  | { kind: 'remove'; member: TeamMember }
  | { kind: 'leave' }
  | { kind: 'make-team' }
  | { kind: 'make-personal' };

export function TeamMembersDialog({ project, onClose }: { project: OwnProject; onClose: () => void }) {
  // The chat's projects, or Settings › Projects' own (ProjectsDataProvider).
  const data = useProjectsDataIfAny();
  const { user } = useAuth();
  const me = user?.id;
  const listed = data?.userProjects.list?.find(p => p.id === project.id);
  const [view, setView] = useState<TeamMembersView | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<SpaceRole>('editor');
  const [myName, setMyName] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [keep, setKeep] = useState<Set<string>>(new Set());

  const reload = useCallback(async () => {
    try {
      const v = await teamProjectsApi.members(project.id);
      setView(v);
      setKeep(new Set(v.otherSpaceMembers.map(o => o.userId)));
    } catch (err) {
      setError(errorText(err, `Couldn't read ${project.name}'s members`));
    }
  }, [project.id, project.name]);
  useEffect(() => { void reload(); }, [reload]);

  /**
   * One change at a time: then the members and the sidebar's projects again, and only then `after`, so a draft it
   * clears (your name for it) isn't shown as the old value meanwhile. A change that ends your membership (`left`, a
   * Leave) reads only the projects: its members are no longer yours to read. Only `fn` failing is the change failing:
   * the members' reload reports its own error, and the sidebar's catches up on its next load.
   */
  const act = async (fn: () => Promise<unknown>, fallback: string, after?: () => void, left = false): Promise<boolean> => {
    if (busy) return false;
    setBusy(true); setError(''); setNote('');
    try {
      await fn();
    } catch (err) {
      setError(errorText(err, fallback));
      setBusy(false);
      setConfirm(null);
      return false;
    }
    await Promise.all([left ? undefined : reload(), data?.userProjects.reload().catch(() => {})]);
    after?.();
    setBusy(false);
    setConfirm(null);
    return true;
  };

  const can = view ? memberAbilities(view, me) : null;
  const self = view?.members.find(m => m.userId === me);
  const shownName = myName ?? self?.name ?? project.name;
  const projectName = listed?.name ?? project.name;
  // Scratch collects every session with no repository: it can't be a team project (409 scratch_project). The server
  // says which it is (`scratch`, from the project's own name and repositories, as makeTeam refuses it), not whichever
  // repository-free project collects sessions or what the owner calls it, so a Notes project with none can become one.
  const mayMakeTeam = view && !view.team && view.role === 'owner' && !view.scratch && !listed?.archived;

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    const who = email.trim();
    if (!who) return;
    void act(async () => {
      const out = await teamProjectsApi.add(project.id, who, role);
      setNote(addedNote(who, out, projectName));
    }, "Couldn't add them", () => setEmail(''));
  };

  const confirmView = confirm && (() => {
    if (confirm.kind === 'remove') {
      const who = confirm.member.displayName || confirm.member.email;
      return {
        title: `Remove ${who} from ${projectName}?`,
        body: <p>Their sessions in it move to a project of their own, and they lose its Project files. Their automations in it pause.</p>,
        label: 'Remove', destructive: true,
        run: () => act(() => teamProjectsApi.remove(project.id, confirm.member.userId), "Couldn't remove them"),
      };
    }
    if (confirm.kind === 'leave') {
      return {
        title: `Leave ${projectName}?`,
        body: <p>Your sessions in it move to a project of your own, and you lose its Project files. Your automations in it pause until you rejoin and resume them, or move them to a project of yours. An owner can add you back.</p>,
        label: 'Leave', destructive: true,
        run: () => act(() => teamProjectsApi.remove(project.id, me ?? ''), "Couldn't leave", onClose, true),
      };
    }
    if (confirm.kind === 'make-personal') {
      return {
        title: `Make ${projectName} personal?`,
        body: <p>It goes back to being only yours, and its pending team-project invites are withdrawn. Its sessions, automations and Project files stay as they are.</p>,
        label: 'Make personal', destructive: false,
        run: () => act(() => teamProjectsApi.makePersonal(project.id), "Couldn't make it personal"),
      };
    }
    const others = view?.otherSpaceMembers ?? [];
    return {
      title: `Make ${projectName} a team project?`,
      body: (
        <>
          <p>You can then add people to it. Each member sees the project and its Project files at their role, and starts their own sessions in it; your sessions stay yours.</p>
          {others.length > 0 && (
            <>
              <p>These people can open its Project files already. Keep them as members, at the same role? Anyone you untick loses the files.</p>
              <div className="chat-tm-keep">
                {others.map(o => (
                  <Checkbox key={o.userId} isSelected={keep.has(o.userId)} isDisabled={busy}
                    onChange={on => setKeep(k => { const n = new Set(k); if (on) n.add(o.userId); else n.delete(o.userId); return n; })}>
                    {o.displayName || o.email} · {TEAM_ROLE_LABEL[o.role]}
                  </Checkbox>
                ))}
              </div>
            </>
          )}
        </>
      ),
      label: 'Make team project', destructive: false,
      run: () => act(async () => {
        const out = await teamProjectsApi.makeTeam(project.id, others.length > 0 ? [...keep] : undefined);
        setNote(`${projectName} is a team project${out.members > 1 ? ` with ${out.members} members` : ''}${out.invited ? `, and ${out.invited} pending ${out.invited === 1 ? 'invite' : 'invites'}` : ''}.`);
      }, "Couldn't make it a team project"),
    };
  })();

  return (
    <ModalOverlay isOpen isDismissable={!busy} onOpenChange={open => { if (!open) onClose(); }} className={LP_THEME}>
      <Modal size="medium" className="chat-ps-modal">
        <Dialog className="chat-ps-dialog" aria-label={`${projectName} members`}>
          <div className="chat-ps-head">
            <div className="chat-ps-heading">
              <Heading slot="title" level={2} size="medium">{confirmView ? confirmView.title : `${projectName} members`}</Heading>
              {!confirmView && (
                <p className="chat-ps-sub">
                  {view?.team === false
                    ? 'A personal project: only you. Make it a team project to add people.'
                    : 'Everyone here sees the project and its Project files, and starts their own sessions in it.'}
                </p>
              )}
            </div>
            <IconButton icon="cancel" variant="minimal" size="small" aria-label="Close" onPress={onClose} isDisabled={busy} />
          </div>
          <div className="chat-ps-body">
            {error && <Alert status="error" hideIcon className="chat-ps-alert"><AlertText><p>{error}</p></AlertText></Alert>}
            {note && !confirmView && <Alert status="success" hideIcon className="chat-ps-alert"><AlertText><p role="status">{note}</p></AlertText></Alert>}
            {!view && !error && <ProgressBar isIndeterminate size="small" variant="spinner" aria-label="Reading the members" />}

            {confirmView ? (
              <div className="chat-tm-confirm">{confirmView.body}</div>
            ) : view && can && (
              <>
                {can.add && (
                  <form className="chat-tm-add" onSubmit={add} aria-label={`Add people to ${projectName}`}>
                    <TextField value={email} onChange={setEmail} type="email" isDisabled={busy} className="chat-tm-email" aria-label="Email">
                      <Label>Add someone by email</Label>
                      <Input placeholder="name@example.com" spellCheck={false} />
                    </TextField>
                    <RolePicker label="Their role" value={role} onChange={setRole} isDisabled={busy} />
                    <Button type="submit" variant="primary" size="small" isDisabled={busy || !email.trim()}>Add</Button>
                  </form>
                )}
                {can.add && <p className="chat-ps-section-note chat-tm-add-note">Someone not signed in to termag yet gets a team-project invite, and joins when they first sign in.</p>}

                <section className="chat-ps-section" aria-label="Members">
                  <h3 className="chat-ps-section-title">Members · {view.members.length}</h3>
                  <ul className="chat-ps-group chat-tm-list">
                    {view.members.map(m => {
                      const who = m.displayName || m.email;
                      const mine = m.userId === me;
                      return (
                        <li key={m.userId} className="chat-ps-row chat-tm-row">
                          <PersonAvatar userId={m.userId} look="plain" className="chat-tm-avatar" initials={initials(who)} />
                          <span className="chat-ps-row-text">
                            <span className="chat-ps-row-title">{who}{mine ? ' (you)' : ''}</span>
                            <span className="chat-ps-row-note">{m.email}{m.creator ? ' · made it' : ''}</span>
                          </span>
                          {can.manage(m)
                            ? <RolePicker label={`Role of ${m.email}`} value={m.role} isDisabled={busy}
                                onChange={next => void act(() => teamProjectsApi.setRole(project.id, m.userId, next), "Couldn't change the role")} />
                            : <span className="chat-tm-role-text">{TEAM_ROLE_LABEL[m.role]}</span>}
                          {can.manage(m) && (
                            <Button size="small" variant="minimal" aria-label={`Remove ${m.email}`} isDisabled={busy} onPress={() => setConfirm({ kind: 'remove', member: m })}>Remove</Button>
                          )}
                        </li>
                      );
                    })}
                    {view.invites.map(i => (
                      <li key={i.id} className="chat-ps-row chat-tm-row chat-tm-invited">
                        <span className="chat-tm-avatar" aria-hidden="true">{initials(i.email)}</span>
                        <span className="chat-ps-row-text">
                          <span className="chat-ps-row-title">{i.email}</span>
                          <span className="chat-ps-row-note">Invited · joins when they first sign in to termag</span>
                        </span>
                        <span className="chat-tm-role-text">{TEAM_ROLE_LABEL[i.role]}</span>
                        {can.add && (
                          <Button size="small" variant="minimal" aria-label={`Withdraw the invite to ${i.email}`} isDisabled={busy}
                            onPress={() => void act(() => teamProjectsApi.withdrawInvite(project.id, i.id), "Couldn't withdraw the invite")}>Withdraw</Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>

                {view.team && self && (
                  <section className="chat-ps-section" aria-label="Your name for it">
                    <h3 className="chat-ps-section-title">Your name for it</h3>
                    <p className="chat-ps-section-note">What your sidebar calls it. The others keep theirs.</p>
                    <form className="chat-tm-add" onSubmit={e => {
                      e.preventDefault();
                      const next = shownName.trim();
                      if (!next || next === self.name) return;
                      void act(() => teamProjectsApi.nameForMe(project.id, next), "Couldn't rename it for you", () => setMyName(null));
                    }}>
                      <TextField value={shownName} onChange={setMyName} isDisabled={busy} className="chat-tm-email" aria-label="Your name for it">
                        <Input spellCheck={false} maxLength={60} />
                      </TextField>
                      <Button type="submit" size="small" isDisabled={busy || !shownName.trim() || shownName.trim() === self.name}>Save</Button>
                    </form>
                  </section>
                )}

                {(view.team || mayMakeTeam) && (
                  <section className="chat-ps-section" aria-label="Team project">
                    <h3 className="chat-ps-section-title">Team project</h3>
                    <div className="chat-ps-group">
                      {mayMakeTeam && (
                        <div className="chat-ps-row">
                          <Icon name="group" size="medium" aria-hidden="true" className="chat-ps-row-icon" />
                          <span className="chat-ps-row-text">
                            <span className="chat-ps-row-title">Make it a team project</span>
                            <span className="chat-ps-row-note">Then add people: each sees it at their role.</span>
                          </span>
                          <Button size="small" isDisabled={busy} onPress={() => setConfirm({ kind: 'make-team' })}>Make team project…</Button>
                        </div>
                      )}
                      {view.team && (
                        <div className="chat-ps-row">
                          <Icon name="person" size="medium" aria-hidden="true" className="chat-ps-row-icon" />
                          <span className="chat-ps-row-text">
                            <span className="chat-ps-row-title">Make it personal</span>
                            <span className="chat-ps-row-note">{can.makePersonal.ok ? 'Only yours again' : can.makePersonal.why}</span>
                          </span>
                          <Button size="small" isDisabled={busy || !can.makePersonal.ok} onPress={() => setConfirm({ kind: 'make-personal' })}>Make personal…</Button>
                        </div>
                      )}
                      {view.team && (
                        <div className="chat-ps-row">
                          <Icon name="door-exit" size="medium" aria-hidden="true" className="chat-ps-row-icon" />
                          <span className="chat-ps-row-text">
                            <span className="chat-ps-row-title">Leave {projectName}</span>
                            <span className="chat-ps-row-note">{can.leave.ok ? 'Your sessions in it move to a project of your own' : can.leave.why}</span>
                          </span>
                          <Button size="small" variant="destructive" isDisabled={busy || !can.leave.ok} onPress={() => setConfirm({ kind: 'leave' })}>Leave…</Button>
                        </div>
                      )}
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
          <div className="chat-ps-foot">
            {confirmView ? (
              <ButtonGroup>
                <Button variant="minimal" isDisabled={busy} onPress={() => setConfirm(null)}>Cancel</Button>
                <Button variant={confirmView.destructive ? 'destructive' : 'primary'} autoFocus isDisabled={busy} onPress={() => void confirmView.run()}>
                  {busy ? 'Working…' : confirmView.label}
                </Button>
              </ButtonGroup>
            ) : (
              <ButtonGroup><Button variant="primary" onPress={onClose} isDisabled={busy}>Done</Button></ButtonGroup>
            )}
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
