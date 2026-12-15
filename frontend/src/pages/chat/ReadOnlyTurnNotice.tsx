// A turn the box ran read-only although the chat asked for full tools (agent
// chat-runner.js settleTurnMode): why, and what gives the tools back. While
// the newest turn is read-only, a quiet Read-only chip at the end of the
// composer's status line opens all of it in a popover. The transcript says it
// once, as one line under the person's message, where the session goes
// read-only or its reason or fix changes (chat/sdkChat.ts marks the other
// turns `repeat`), so it is not mistaken for the model's own account of
// missing tools, and is not repeated on every turn.
import { useEffect } from 'react';
import { Button, Dialog, DialogTrigger, Heading, Popover } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { LP_THEME } from '../../launchpad/theme';
import { useProjects } from '../../contexts/ProjectContext';
import { chatAgentOf } from '../../chat/simpleChat';
import type { ReadOnlyTurn } from '../../chat/sdkChat';

/** Who the turn's agent is and what its read-only tier lets it do (chat/simpleChat.ts chatAgentOf; on the Claude Code engine a chat on another backend's model names the model — chat/composer.ts chatNoticeAgentName). */
export interface ReadOnlyAgent { name: string; readTier: string }
const CLAUDE: ReadOnlyAgent = { name: 'Claude', readTier: 'only Read, Grep and Glob this turn: no shell, no edits, no MCP servers' };

/** Text with its `code` spans (the commands in a fix) as <code>, the rest as it is. */
function withCode(text: string) {
  return text.split(/(`[^`]+`)/).map((part, i) => (/^`[^`]+`$/.test(part) ? <code key={i}>{part.slice(1, -1)}</code> : part));
}

/**
 * A reason with the branch it names as code. The box writes it as plain words
 * (chat-runner.js ownTreeRefusal: "branch <name> was checked out from a pull
 * request", "branch <name> tracks …"), so only the name after "branch" is code.
 */
export function reasonParts(reason: string): Array<{ text: string; code?: true }> {
  const out: Array<{ text: string; code?: true }> = [];
  const re = /\bbranch (\S+?) (?=was |tracks |is )/g;
  let at = 0;
  for (const m of reason.matchAll(re)) {
    const start = m.index! + 'branch '.length;
    out.push({ text: reason.slice(at, start) }, { text: m[1], code: true });
    at = start + m[1].length;
  }
  out.push({ text: reason.slice(at) });
  return out.filter(p => p.text);
}

function reasonText(reason: string) {
  return reasonParts(reason).map((p, i) => (p.code ? <code key={i}>{p.text}</code> : p.text));
}

/** Everything the notice says: what the agent has this turn, why the box refused full tools, and the fix, or that it is on purpose. */
export function ReadOnlyDetails({ reason, fix, agent = CLAUDE }: ReadOnlyTurn & { agent?: ReadOnlyAgent }) {
  return (
    <>
      <p>{agent.name} has {agent.readTier}. The box refused full tools because {reasonText(reason)}.</p>
      {fix
        ? <p>To get them back, in a terminal on the box, {withCode(fix)}. The next message then runs with every tool.</p>
        : <p>That is on purpose for this checkout, so its turns stay read-only.</p>}
    </>
  );
}

/**
 * The transcript's line under the message of a turn that went read-only, or
 * whose reason or fix changed: why, and the fix when there is one, as it is
 * the one thing to do about it. The rest is behind the composer's chip.
 */
export function ReadOnlyTurnLine({ reason, fix, agent = CLAUDE }: ReadOnlyTurn & { agent?: ReadOnlyAgent }) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  return (
    <div className={`${LP_THEME} sdk-readonly`} role="note">
      <Icon name="lock" size="small" aria-hidden="true" />
      <span>
        {agent.name} can only read from here, because {reasonText(reason)}.
        {fix && <> To get full tools back, in a terminal on the box, {withCode(fix)}.</>}
      </span>
    </div>
  );
}

/** The line for a session's turn, naming its agent (chatAgentOf). */
export function ReadOnlyTurnLineFor({ projectId, workstream, reason, fix }: { projectId: string; workstream: string } & ReadOnlyTurn) {
  const project = (useProjects().projects ?? []).find(p => p.id === projectId);
  const agent = project ? chatAgentOf(project, workstream) : null;
  return <ReadOnlyTurnLine reason={reason} fix={fix} agent={agent ? { name: agent.name, readTier: agent.readTier } : undefined} />;
}

/**
 * The composer's chip while the newest turn is read-only (ChatState.readOnly):
 * a press opens what the transcript's notice used to say every turn.
 */
export function ReadOnlyChip({ readOnly, agent = CLAUDE }: { readOnly: ReadOnlyTurn; agent?: ReadOnlyAgent }) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  return (
    <div className={`${LP_THEME} chat-readonly-chip`}>
      <DialogTrigger>
        <Button variant="minimal" size="small" className="chat-readonly-btn">
          <Icon name="lock" size="small" aria-hidden="true" />
          Read-only
        </Button>
        <Popover className={`${LP_THEME} chat-readonly-pop`} placement="top end">
          <Dialog>
            <Heading slot="title" level={3} size="small">This session is read-only</Heading>
            <ReadOnlyDetails {...readOnly} agent={agent} />
          </Dialog>
        </Popover>
      </DialogTrigger>
    </div>
  );
}
