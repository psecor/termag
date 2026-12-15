// New chat in the simple UI: one composer. The question above it names the
// repository (with user-projects-enabled, the project),
// the Claude model and the permissions sit in its bar, and the
// drawer under it says where the session runs: a new box (the server claims
// a warm one when the pool has one, else launches one) or one of yours, its space and names, and with
// automations-enabled whether it runs on a schedule instead. Sending the
// message starts the chat; the first message waits in the chat until Claude
// can take it (chat/newChat.ts), handed to the orchestrator as soon as the session exists (handOffFirstMessage).
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useProjects } from '../../contexts/ProjectContext';
import { useAuth } from '../../contexts/AuthContext';
import { automationsApi, chatApi, credentialsApi, environmentsApi, instancesApi, projectsApi, spacesApi, workstreamsApi } from '../../services/api';
import { useScheduleCheck } from '../../components/AutomationFields';
import { automationHref } from '../../chat/automationsView';
import { useAutomations, useAutomationsEnabled } from '../../chat/useAutomations';
import { draftBody, draftCron, emptyDraft, type AutomationDraft, defaultNotesFor } from '../../utils/automationDraft';
import { isSetupOff } from '../../utils/boxSetup';
import { FLAGS, useFlag } from '../../flags';
import { useDictation } from '../../chat/useDictation';
import { DictationButton, DictationNote } from '../../chat/DictationButton';
import { blocksManagedBox, type BoxGateState } from '../../boxGate';
import { boxFeed } from '../../services/boxFeed';
import { noteAddBoxClick, noteBoxClaimed, noteProjectCreated } from '../../services/claimTiming';
import { replaySessionId } from '../../observability';
import { BOX_NAME_ERROR, isValidBoxName } from '../../utils/boxNames';
import { funnyProjectName, isBoxFailedRefusal } from '../../utils/projectStart';
import { repoKey, suggestedName, type RepoPick } from '../../utils/repoPick';
import { chatHref, repoNeedsTrust, repoStartsTrusted } from '../../chat/simpleChat';
import {
  newChatNames, orchestratorOption, queueKey, readLastPick, readLastStart, readPermissionPick, rememberStartPick, sessionWords, startBlocker, worktreeName,
  worktreeTargets, writeLastPick, writeLastStart, writePermissionPick, writeQueued,
} from '../../chat/newChat';
import { CODEX_CHAT_PROVIDER, chatModelWire, chatAgentName, chatAttachmentsRefusal, chatModelTakesFiles, chatModelTakesImages, chatModelTakesPdfs, isCodexModel, isSelfhostModel, isVercelModel, parseChatModelId, newChatCreateFields, noRepoCreateFields, repoTriggerLabel, type ChatEffortId, type ChatModelId } from '../../chat/composer';
import { CHAT_PROVIDER_ID, PROVIDERS } from '../../providers/registry';
import { isSendKey } from '../../chat/compose';
import type { Instance, Project } from '../../types';
import { SpacePicker } from './SpacePicker';
import { RepoPicker } from './RepoPicker';
import { ProjectPicker } from './ProjectPicker';
import { FirstProject } from './FirstProject';
import { useNewProject } from './NewProjectHost';
import { useUserProjectList } from '../../chat/useUserProjectList';
import {
  checkoutBaseName, defaultUserProject, nextCheckoutName, offeredProjects, projectCreateRepos, projectSelection, projectWorktreeTargets,
  readLauncherProject, RESERVED_CHECKOUT_NAMES, writeLauncherProject,
} from '../../chat/projectPick';
import { Button, Link as LpLink } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { SchedulePicker } from './SchedulePicker';
import { ModelPicker } from '../../chat/ModelPicker';
import { writeEffortPick } from '../../chat/useChatEffort';
import { PermissionPicker } from '../../chat/PermissionPicker';
import { writeModelPick } from '../../chat/useChatModel';
import { CheckoutPicker, OWN_CLONE, type WorktreeBase } from './CheckoutPicker';
import { WorktreePill } from './WorktreePill';
import { OrchestratorToggle } from '../../chat/OrchestratorToggle';
import { launchableBoxes, LaunchDrawer, NEW_BOX, newBoxSummary, placementBoxes } from './LaunchDrawer';
import { useBoxPlacement } from '../../hooks/useBoxPlacement';
import { AUTO, autoChoice, hotBoxNote, repoWordsFor } from '../../chat/boxPlacement';
import { writeHotBoxNotice } from '../../chat/hotBoxNotice';
import { BoxSizeSelect } from '../../components/BoxSizePicker';
import { BoxDiskInput } from '../../components/BoxDiskField';
import { useBoxDiskPick, useBoxSizePick, useBoxSizes } from '../../hooks/useBoxSizes';
import { useWarmBoxReady } from '../../hooks/useWarmBoxReady';
import { useEnvironmentPool } from '../../hooks/useEnvironmentPool';
import { poolHasBox, POOL_READY_HINT } from '../../utils/environmentPool';
import { preselectedSize, REPO_DEFAULT, sizeToSend } from '../../utils/boxSize';
import { diskInputError, diskToSend } from '../../utils/boxDisk';
import { canStartBox } from '../../utils/boxPower';
import { composeWakeTarget, useComposeWake } from '../../chat/composeWake';
import { beginSessionStart, sessionStartHref, StartError, useRunningSessionStarts, type StartFailure, type StartStep, type StartTarget } from '../../chat/sessionStart';
import { SendIcon } from '../../chat/ComposerIcons';
import { useAutomationVercelModels, useChatModelOptions } from '../../chat/useChatModelOptions';
import { ChatHistoryButton } from './chatChrome';
import { useSpaceStep } from '../../chat/useSpaceStep';
import { useSimpleDataIfAny } from './simpleData';
import { githubRepoUrl } from '../../utils/repoPick';
import { selectionRepos, toggleRepo, type ListedPick } from '../../utils/multiRepo';
import { useEnvironmentSelection, useEnvironments } from '../../hooks/useEnvironments';
import type { EnvironmentRepoView, EnvironmentView, UserProjectView } from '../../services/api';
import { EnvironmentCheckouts } from '../../components/EnvironmentCheckouts';
import { checkoutsPin } from '../../utils/environments';
import { EnvironmentSelect } from './EnvironmentSelect';
import { useSessionRefDrop } from '../../chat/useSessionRefDrop';
import { useComposerAttachments } from '../../chat/useComposerAttachments';
import { ComposerAttach } from '../../chat/ComposerAttach';
import { ComposerImages } from '../../chat/ChatImages';
import { MAX_CHAT_TEXT, messageTooLong, withTextFiles } from '../../chat/chatTextFiles';
import { boxTakesFiles, chatNeverUpMessage, keepChatFile, waitForChatFile } from '../../chat/chatSpaceFiles';
import { storage, writeDraft } from '../../chat/useHandedDraft';
import { boxHasLiveGrant } from '../../chat/chatSpaces';
import { uploadFile as uploadSpaceFile } from '../../services/spaceTransfer';
import { holdFirstImages, queuedFirstText, releaseFirstImages } from '../../chat/firstImages';
import { recordTypedChatCommand } from '../../usageEvents';
import { handOffQueued } from '../../chat/useQueuedMessage';
import { queuedSender } from '../../chat/firstSend';
import { clearNewChatDraft, readNewChatDraft, scheduleDraftOf, serializeNewChatDraft, writeNewChatDraft, type NewChatDraft } from '../../chat/newChatDraft';
import { boxPickKey } from '../../hooks/useBoxSizes';

/** The power states the server takes a session on with Runs on: Auto, waking the box (backend services/projectSetup.ts WAKEABLE_BOX_STATUSES). */
const WAKEABLE_STATUSES = ['stopped', 'hibernated', 'starting', 'stopping', 'hibernating'];

/** The automation API's prompt cap (backend routes/automations.ts MAX_PROMPT). */
const MAX_AUTOMATION_PROMPT = 20_000;

const PROJECT_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/** No repository picked: one object, so a project with none reads as the same pick from render to render. */
const EMPTY_PICK: RepoPick = { kind: 'empty' };

/**
 * Hand a new session's queued first message to the orchestrator at once: the same send, claim and send id
 * as the session's own view (chat/useQueuedMessage.ts handOffQueued, chat/firstSend.ts), asking to wait for a chat
 * that isn't up yet. Never awaited: the session opens now, and shows the message queued, then held, until it goes in.
 * Its pick of effort goes too: the server drops it for a chat that takes none.
 */
function handOffFirstMessage(projectId: string, workstream: string, reloadProjects: () => Promise<unknown>) {
  handOffQueued({
    key: queueKey(projectId, workstream), projectId, workstream, raw: true,
    send: queuedSender,
    // The list reads the session's waiting message (heldWaiting), so the sidebar says it's starting: read it now, as
    // nothing else does for a session with no clone to poll for (Bugbot on #1976).
    onSent: () => { void reloadProjects().catch(() => {}); },
  });
}


/** Phone drawer has no docked list, so New chat needs the same Chats control
 *  as a conversation. The composer stays the child; the stack is `display:
 *  contents` until the phone layout. */
function NewChatFrame({ children, composerResize = false }: { children: React.ReactNode; composerResize?: boolean }) {
  return (
    <div className="chat-new-page" data-composer-resize={composerResize || undefined}>
      <div className="chat-new-stack">
        <ChatHistoryButton />
        {children}
      </div>
    </div>
  );
}

function apiError(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? fallback;
}

function apiCode(err: unknown): string | undefined {
  return (err as { response?: { data?: { code?: string } } })?.response?.data?.code;
}

/**
 * Whether a start that failed can be asked again as it was, from the starting page. Only when termag answered that
 * what it needed wasn't there (502, 503, 504: the box's agent, a gateway), so nothing was made. Any other answer is
 * the same again, and with no answer at all the request may have made the session: New session, then, with the
 * message (Devin on #2250).
 */
function startRetry(err: unknown): { retry: true } | { back: true } {
  const status = (err as { response?: { status?: number } })?.response?.status;
  return status === 502 || status === 503 || status === 504 ? { retry: true } : { back: true };
}

/** A start's failure in words; with no answer from termag, that the session may have started anyway. */
function startFailureText(err: unknown, fallback: string): string {
  if ((err as { response?: unknown })?.response) return apiError(err, fallback);
  return `${apiError(err, fallback)}. termag couldn't tell whether it started: check your sessions list before sending again.`;
}

/** What New session had picked at a Send, for the starting page's way back to put back. */
interface LauncherPicks {
  box: string | null;
  project: string | null;
  /** From a repository, not a project (projectMode off for this Send). */
  fromRepository: boolean;
  name: string | null;
  boxName: string | null;
  checkout: { box: string | null; choice: string } | null;
  worktreeBase: WorktreeBase;
}

const browserStore = () => (typeof localStorage !== 'undefined' ? localStorage : null);

export function NewChat() {
  const navigate = useNavigate();
  const { user } = useAuth();
  // A session still starting from an earlier Send (Back out of its starting page leaves it going): said, with the way
  // to it, so a Send here isn't taken for its retry (Bugbot on #2250).
  const stillStarting = useRunningSessionStarts(user?.id ?? null)[0] ?? null;
  const simple = useSimpleDataIfAny();
  const { projects, reloadProjects } = useProjects();
  // The project list as it is now: a wait that outlives the render Send started in must read a just-created project
  // once it arrives, not the snapshot Send captured (Cursor on #2837).
  const projectsNow = useRef(projects);
  projectsNow.current = projects;
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const [params] = useSearchParams();
  // The repository and space the last chat started with open again here, and
  // the model and effort last picked in any composer (chat/newChat.ts readLastPick).
  const [last] = useState(() => readLastStart(browserStore()));
  const [lastPick] = useState(() => readLastPick(browserStore()));
  const spaceStep = useSpaceStep(params.get('space'), last.space);
  const rootRef = useRef<HTMLFormElement>(null);
  // Arriving here (the New session button, ⌘⇧O, or ⌘⇧O again while here: a
  // new history entry each time) puts the cursor in the message.
  const { key: visit, state: arrival } = useLocation();
  // Back from a session's starting page: the picks Send was made with, so the next Send goes where that one would
  // have (pages/chat/SessionStart.tsx, Bugbot on #2250).
  const backPicks = ((arrival as { picks?: unknown } | null)?.picks ?? null) as LauncherPicks | null;
  // The draft this account left here unsent (chat/newChatDraft.ts): its message and choices, kept in this browser, so
  // a visit to a conversation and back, or a reload, finds them. A failed start's way back brings its own instead, and
  // ?project=, ?environment= and ?schedule= still choose those. Read once, for the account signed in at mount.
  const [draftOwner] = useState(() => user?.id ?? null);
  const [kept] = useState<NewChatDraft | null>(() => {
    const recovering = backPicks != null || typeof (arrival as { draft?: unknown } | null)?.draft === 'string';
    return recovering ? null : readNewChatDraft(browserStore(), draftOwner);
  });
  // The draft this visit last kept (chat/newChatDraft.ts), or the mount snapshot until it writes. A later same-page
  // URL navigation reads it rather than `kept`, so it follows the choices the visit has made since the mount.
  const storedDraft = useRef<NewChatDraft | null>(kept);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { messageRef.current?.focus(); }, [visit]);
  // After a menu closes, which hands focus back to its trigger first (React Aria), then to the message.
  function focusMessageSoon() { setTimeout(() => messageRef.current?.focus(), 0); }

  const [repoPick, setPick] = useState<RepoPick>(last.pick ?? { kind: 'empty' });
  // An environment names the repositories instead of the
  // picker: ?environment= (an environment's New session) opens on it.
  // An environment's page passes the environment it opens New session with, so the first frame has it (no pop-in).
  // environment-selection-enabled off: no picker at all, not even the empty one that offers New environment.
  const environmentSelection = useEnvironmentSelection();
  const [environments, environmentsRead] = useEnvironments(true, (arrival as { environment?: EnvironmentView } | null)?.environment ?? null);
  // It follows the URL on a mounted page, as ?schedule= does: New session after an environment's is the same route.
  // Reset while rendering (React's derived-state pattern), so no frame shows the last one's environment.
  const environmentParam = params.get('environment') ?? '';
  const [environmentName, setEnvironmentName] = useState(() => environmentParam || (params.has('environment') ? '' : kept?.environment ?? ''));
  const [environmentFor, setEnvironmentFor] = useState(environmentParam);
  if (environmentFor !== environmentParam) {
    setEnvironmentFor(environmentParam);
    setEnvironmentName(environmentParam);
  }
  const environment = environments.find(e => e.name === environmentName) ?? null;
  // The repositories it resolves to now (a pointer's file is read on the server): what the trust pill asks about.
  // Each repository at the branch it is cloned on (absent: its default), as Full access is granted for them.
  const [environmentRepos, setEnvironmentRepos] = useState<{ id: string; repos: EnvironmentRepoView[]; error?: string } | null>(null);
  // Bumped when a create says they changed since (409 environment_repos_changed), to read them again.
  const [environmentReads, setEnvironmentReads] = useState(0);
  useEffect(() => {
    if (!environment) return;
    let cancelled = false;
    environmentsApi.resolved(environment.id)
      .then(r => { if (!cancelled) setEnvironmentRepos({ id: environment.id, repos: r.repos, ...(r.repos.length ? {} : { error: r.warnings.join('; ') || `${environment.name} names no repository` }) }); })
      .catch(() => { if (!cancelled) setEnvironmentRepos({ id: environment.id, repos: [], error: `Could not read ${environment.name}` }); });
    return () => { cancelled = true; };
  }, [environment?.id, environmentReads]);
  // New session starts from a project, with user-projects-enabled:
  // the pill follows the URL, the draft, or the last explicit picker choice, with the server's activity order
  // as a fallback. From a repository…, or
  // projects that fail to load, bring today's repository picker back; the server still files the session
  // under the project for its repositories. An environment names the repositories instead, as before.
  const projectsOn = useFlag(FLAGS.userProjects, false);
  const userProjects = useUserProjectList(projectsOn);
  const projectParam = params.get('project');
  const keptProject = projectParam === null && kept ? kept : null;
  const [projectChoice, setProjectChoice] = useState<string | null>(() => backPicks?.project ?? keptProject?.project ?? null);
  const [rememberedProject, setRememberedProject] = useState(() => readLauncherProject(browserStore(), draftOwner));
  const [fromRepository, setFromRepository] = useState(() => backPicks?.fromRepository === true || keptProject?.fromRepository === true);
  // A new ?project= (New session here, on a mounted page) is picked afresh, as ?environment= is.
  const [projectFor, setProjectFor] = useState(projectParam);
  if (projectFor !== projectParam) {
    setProjectFor(projectParam);
    setProjectChoice(null);
    setFromRepository(false);
  }
  const projectMode = projectsOn && !fromRepository && userProjects.kind !== 'failed' && !environment;
  const projectList = userProjects.kind === 'ready' ? userProjects.projects : [];
  const userProject = projectMode
    ? offeredProjects(projectList).find(p => p.id === projectChoice)
      ?? defaultUserProject(projectList, projectParam ?? (user?.id === draftOwner ? rememberedProject : null))
    : null;
  const [projectOpen, setProjectOpen] = useState(false);
  function rememberProject(id: string) {
    if (!draftOwner || user?.id !== draftOwner) return;
    writeLauncherProject(browserStore(), draftOwner, id);
    setRememberedProject(id);
  }
  // A project made (New project's dialog) or restored: listed at once, picked and remembered for the next New session;
  // Send makes its first checkout on the box Runs on picked.
  function projectMade(p: UserProjectView) {
    userProjects.upsert(p);
    rememberProject(p.id);
    setProjectChoice(p.id); setNameEdit(null); setBoxEdit(null); setCheckoutPick(null); setError(''); focusMessageSoon();
  }
  // None at all, archived ones included (those are restored from the picker's search): FirstProject in place of
  // the sentence, where New project's dialog is (NewProjectHost.tsx).
  const canMakeProject = useNewProject() != null;
  const firstProject = canMakeProject && projectMode && userProjects.kind === 'ready' && projectList.length === 0;
  // What the project stands for as a repository pick, so Send, the permission pill, the size and Runs on: Auto read it as a picked repository.
  const projectPicked = useMemo(() => (userProject ? projectSelection(userProject) : null), [userProject]);
  const noRepoProject = !!userProject && userProject.repos.length === 0;
  const pick: RepoPick = projectMode ? projectPicked?.pick ?? EMPTY_PICK : repoPick;
  // More repositories ticked after the pick: two or more make a multi-repo
  // project. Only with multi-repo-projects-enabled.
  // A project's own come with it.
  const multiRepoOn = useFlag(FLAGS.multiRepo, false);
  const [morePicked, setMore] = useState<ListedPick[]>(() => kept?.more ?? []);
  const more = projectMode ? projectPicked?.more ?? [] : multiRepoOn ? morePicked : [];
  // Run on a schedule: the same box and repository,
  // but an automation instead of a chat; the first message is its prompt.
  // The drawer's schedule dialog picks it (pages/chat/SchedulePicker.tsx).
  const automationsOn = useFlag(FLAGS.automations, false);
  // The automations rework: a new automation wakes its box for each run unless the person turns it off.
  const automationsRework = useFlag(FLAGS.automationsRework, false);
  const newScheduleDraft = () => emptyDraft({ wakeBox: automationsRework });
  // ?schedule=1 (the simple UI's New automation) starts on On a schedule,
  // and the choice follows the URL when it changes on a mounted page: New
  // session after New automation (or the other way round) is the same route.
  const scheduleParam = params.get('schedule') === '1';
  // The URL's own schedule choice: '1' On, '0' Off, '' for a URL that names none. An absent parameter is not Off: the
  // sidebar's New session drops ?schedule= on the same mounted launcher, which must leave the draft's mode alone.
  const scheduleUrl = params.has('schedule') ? (scheduleParam ? '1' : '0') : '';
  // A kept draft's On a schedule only when the URL says nothing of it. Reset while rendering, as ?environment= is.
  const [schedulePicked, setScheduled] = useState(() => (params.has('schedule') ? scheduleParam : kept?.scheduled ?? scheduleParam));
  const [scheduleFor, setScheduleFor] = useState(scheduleUrl);
  // Whether the person picked in the schedule dialog for this URL selection. Then it is a pick of the visit, saved
  // even where it matches ?schedule= (urlSchedule); the URL's own value is only a default while untouched.
  const [scheduleChosen, setScheduleChosen] = useState(false);
  // A real change only: re-clicking the card already showing is no pick of the visit, so it must not turn the URL's
  // default into an explicit choice (and revive a schedule a visit turned off).
  const chooseSchedule = (next: boolean) => {
    if (next === schedulePicked) return;
    setScheduleChosen(true);
    setScheduled(next);
  };
  if (scheduleFor !== scheduleUrl) {
    setScheduleFor(scheduleUrl);
    setScheduleChosen(false);
    // A URL that names a mode chooses it for this visit. A URL that only drops the parameter keeps the mode the latest
    // draft saved: reading the missing default as Off would turn the visit's own schedule into a one-off session.
    setScheduled(scheduleUrl === '' ? storedDraft.current?.scheduled === true : scheduleUrl === '1');
  }
  const simpleAutomations = useAutomationsEnabled();
  const { reload: reloadAutomations } = useAutomations();
  const scheduled = automationsOn && schedulePicked;
  // Send while Auto is still checking your boxes: it goes as soon as Auto knows where (never a hold on Send). The
  // model the composer showed at Send goes with it, too: the menu loading a remembered pick meanwhile must not
  // change what the message runs on (Devin). A pick changed after Send is the person's, though.
  // The pick itself is stored below (storedPick) and parsed against the harness beside the model menu.
  const [sendModel, setSendModel] = useState<ChatModelId | null>(null);
  const sendWhenPlaced = sendModel !== null;
  // The effort its turns run at, beside the model. Not for a schedule.
  const [effort, setEffortState] = useState<ChatEffortId>(lastPick.effort ?? last.effort);
  const setEffort = (id: ChatEffortId) => { setEffortState(id); writeLastPick(browserStore(), { effort: id }); };
  // Back from a session's starting page (pages/chat/SessionStart.tsx): its message, and the failure that sent it back.
  const startBack = arrival as { draft?: unknown; startFailure?: { message?: unknown; effect?: StartFailure['effect']; launched?: StartFailure['launched']; project?: string } } | null;
  const [message, setMessage] = useState(() => (typeof startBack?.draft === 'string' ? startBack.draft : kept?.message ?? ''));
  // A chat's first message is a message, not keys typed into a pane: it gets a message's room (MAX_CHAT_TEXT), so a
  // long paste a GPT pick keeps in the message is not cut, and a later pick change does not shrink what was typed.
  // A schedule's prompt is the automation's, up to MAX_AUTOMATION_PROMPT (checked with the rest of whyNot).
  const textMax = scheduled ? MAX_AUTOMATION_PROMPT : MAX_CHAT_TEXT;
  const composerResize = useFlag(FLAGS.chatComposerResize, false);
  const [repoOpen, setRepoOpen] = useState(false);
  /** Every other menu closes when one opens: the project menu's own part of that. */
  function closeProjectMenu() { setProjectOpen(false); }
  const [modelOpen, setModelOpen] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  // Bumped when another menu opens or the form sends, so the space menu closes.
  const [spaceMenuEpoch, setSpaceMenuEpoch] = useState(0);
  function dismissSpaceMenu() { setSpaceMenuEpoch(n => n + 1); }
  // Under project-files-enabled a session has no space pill: its
  // space is its project's Project files, which the server sets (services/chatSpace.ts), from a repository too. An
  // automation keeps its pill: it isn't a session of a project, and its space is where it and its runs are listed.
  const projectFilesOn = useFlag(FLAGS.projectFiles, false) && projectsOn;
  // Under the automations rework a schedule has no space pill either: the drawer's project is the
  // automation's, and its notes go to that project's files or My files (Where it lives in the Schedule dialog).
  const spaceUse = projectFilesOn && (!scheduled || automationsRework)
    ? { ...spaceStep, show: false, pending: false, ready: true, error: '', prepare: async (): Promise<string | null> => null, grant: async () => {} }
    : spaceStep;
  const dictation = useDictation({ text: message, setText: setMessage, max: textMax });
  // A session dragged in from the sidebar goes into the message as a reference to it (chat/sessionRef.ts).
  const refDrop = useSessionRefDrop({ input: messageRef, text: message, setText: t => { dictation.onEdit(); setMessage(t); }, max: textMax });
  // A draft's schedule comes back with the message (chat/newChatDraft.ts). The first message's attachments and
  // what it sends are built below, once the model and its options are known: a GLM pick takes no images.
  const [draft, setDraft] = useState<AutomationDraft>(() => {
    if (!kept?.schedule) return newScheduleDraft();
    const d = { ...newScheduleDraft(), ...kept.schedule };
    // A kept My files choice from before the person took My files off their boxes would only be refused (projectPlace.ts):
    // back to the default instead (Devin, #2353).
    if (d.notes === 'mine' && user?.myFilesOnBoxes === false) delete d.notes;
    return d;
  });
  // Editing the schedule's own fields is a pick of the mode they show under: the fields open only while On, so the
  // visit chose a schedule even though the URL's On is its default (unlike a no-op radio re-click: chooseSchedule).
  const changeScheduleDraft = (next: AutomationDraft) => {
    setDraft(next);
    if (schedulePicked) setScheduleChosen(true);
  };
  // Checked here, not in the dialog, so the answer keeps coming once Done closes it.
  const scheduleCheck = useScheduleCheck(draft, scheduled);
  const [fallbackName] = useState(() => funnyProjectName());
  // A project's checkout is named after its first repository, or for a no-repo project its name made a directory
  // name (chat/projectPick.ts checkoutBaseName), never MetaTerm's; people see the project's name, not this.
  const defaults = useMemo(
    () => newChatNames(
      (environment ? environment.name : userProject ? checkoutBaseName(userProject) : suggestedName(pick)) ?? fallbackName,
      userProject ? [...projects.map(p => p.name), ...RESERVED_CHECKOUT_NAMES] : projects.map(p => p.name),
      boxes.map(b => b.name),
    ),
    [pick, environment, userProject, fallbackName, projects, boxes],
  );
  const [nameEdit, setNameEdit] = useState<string | null>(() => backPicks?.name ?? kept?.name ?? null);
  const [boxEdit, setBoxEdit] = useState<string | null>(() => backPicks?.boxName ?? kept?.boxName ?? null);
  const name = (nameEdit ?? defaults.projectName).trim();
  const boxName = (boxEdit ?? defaults.boxName).trim();

  const [gate, setGate] = useState<BoxGateState | undefined>();
  useEffect(() => {
    let cancelled = false;
    credentialsApi.get().then(c => { if (!cancelled) setGate(c.github.boxGate); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);
  const blocked = blocksManagedBox(gate);

  useEffect(() => {
    if (!repoOpen) return;
    function onPointer(e: PointerEvent) {
      if (!rootRef.current?.contains(e.target as Node)) setRepoOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setRepoOpen(false);
    }
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [repoOpen]);

  // A box launched for an attempt whose project was then refused is reused
  // by the retry, so a second Send never launches a second box.
  const [launched, setLaunched] = useState<Instance | null>(null);
  // Runs on: Auto: with box-placement-enabled, New
  // session starts on Auto every time, and Auto is what GET
  // /api/boxes/placement recommends for the repositories picked.
  const placementOn = useFlag(FLAGS.boxPlacement, false);
  // An action on your parked box wakes it rather than waiting on it (the RFC "Don't make people wait on a box"): here,
  // New automation on a parked box.
  const wakeOnAction = useFlag(FLAGS.boxWakeOnAction, false);
  // What the drawer shows picked: AUTO, NEW_BOX, or the id of one of the
  // user's boxes; null until a pick, so the default follows the flag. An
  // explicit pick holds for this session only.
  // An asleep box is woken when it is picked; the start waits until it is up.
  const [boxPicked, setBoxChoice] = useState<string | null>(() => backPicks?.box ?? kept?.box ?? null);
  // The Send-while-Auto state lives above as `sendModel`/`sendWhenPlaced` (the model Send was pressed with). The
  // selection itself is resolved below, once the fetched boxes are known, so a restored box that is gone falls back.
  // The repositories Auto is asked about, as owner/name: the picked one and any ticked (an environment's once read).
  // A pasted URL only once it reads as a GitHub repository, and never as typed: what the person pasted (a token
  // in its userinfo, say) stays out of the query string, which access logs and network recording keep.
  const placementRepos = useMemo(() => {
    if (environment) return environmentRepos?.id === environment.id ? environmentRepos.repos.map(r => r.repo) : [];
    if (userProject) return userProject.repos.map(r => r.repoKey);
    const first = pick.kind === 'listed' ? pick.fullName : pick.kind === 'pasted' ? repoKey(pick.url) ?? '' : '';
    return [first, ...(multiRepoOn ? morePicked.map(r => r.fullName) : [])].filter(Boolean);
  }, [environment, environmentRepos, userProject, pick, multiRepoOn, morePicked]);
  // The size New box would launch at, once the sizes are read (below): the pool keeps each size apart.
  const [placementSize, setPlacementSize] = useState<string | null>(null);
  // Asked again when a box wakes, sleeps, comes or goes.
  const boxesKey = useMemo(() => boxes.map(b => `${b.id}:${b.status}`).sort().join(','), [boxes]);
  // With a project, Auto asks about it: a box with a checkout of the project, rather than of its repositories.
  const placement = useBoxPlacement(placementOn, placementRepos, placementSize, boxesKey, userProject?.id ?? null);
  // The new box's size: the dropdown shows only while box-default-size is on, preselecting what the
  // server says a box for the repository launches at (its .termag/environment.json, utils/boxSize.ts).

  const [wakingId, setWakingId] = useState<string | null>(null);
  // Boxes this visit woke while you typed (chat/composeWake.ts).
  const [composeWoke, setComposeWoke] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => { setComposeWoke(new Set()); }, [visit]);
  // The box whose wake was refused: Send says so instead of waiting on a box nobody is starting.
  const [wakeFailedId, setWakeFailedId] = useState<string | null>(null);
  // With Runs on: Auto, a box on its way down is listed too: a session on it starts it once it's down.
  const ownBoxes = useMemo(() => (placementOn ? placementBoxes(boxes) : launchableBoxes(boxes)), [boxes, placementOn]);
  // Where the session runs: Auto resolved (its box, New box, or AUTO while the placement loads), else the pick.
  const autoResolved = autoChoice({ view: placement.view, failed: placement.failed, boxIds: new Set(ownBoxes.map(b => b.id)), newBox: NEW_BOX });
  // A chosen box that drops out of the list (a reload in flight, a backend
  // restart, a box going away) stays chosen, as it was last seen: Send waits
  // for it rather than quietly launching a new box instead.
  const lastSeenBox = useRef<Instance | null>(null);
  // A draft's box that the fetched list no longer has (deleted since) falls back to the default, instead of holding
  // Send on a box that is gone: only once the list has loaded, though (an empty list before that means "not yet"),
  // and never for a box seen this visit, which stays chosen as it was last seen.
  const restoredBoxGone = boxPicked !== null && boxPicked !== NEW_BOX && boxPicked !== AUTO
    && boxFeed.hasLoaded() && !boxes.some(b => b.id === boxPicked) && lastSeenBox.current?.id !== boxPicked;
  if (restoredBoxGone) setBoxChoice(null);
  const selection = (restoredBoxGone ? null : boxPicked) ?? (placementOn ? AUTO : NEW_BOX);
  const boxChoice = selection === AUTO ? autoResolved ?? AUTO : selection;
  const chosenBox = boxChoice === NEW_BOX ? null : ownBoxes.find(b => b.id === boxChoice) ?? null;
  if (chosenBox) lastSeenBox.current = chosenBox;
  const missingBox = boxChoice !== NEW_BOX && boxChoice !== AUTO && !chosenBox
    ? (lastSeenBox.current?.id === boxChoice ? lastSeenBox.current : null)
    : null;
  const drawerBoxes = missingBox ? [...ownBoxes, missingBox] : ownBoxes;
  // The server takes a project on a box that is up, or still launching (it waits for the agent).
  // With Runs on: Auto it also takes the caller's parked box, and wakes it: Send never waits on a box.
  // A schedule too with box-wake-on-action-enabled: the automation's create takes your parked box and wakes it
  // (backend routes/projects.ts); without it an automation's create still needs its box up.
  const chosenBoxUp = !chosenBox || ['ready', 'provisioning', 'awaiting-agent'].includes(chosenBox.status)
    || ((scheduled ? wakeOnAction : placementOn) && WAKEABLE_STATUSES.includes(chosenBox.status));
  // A scheduled run pinned to another box offers that box's Gateway models, as its runs will use them.
  const vercelBox = scheduled ? (draft.runBox && draft.runBox !== 'auto' ? draft.runBox : chosenBox?.id) : undefined;
  const scopedVercel = useAutomationVercelModels(vercelBox);
  const vercelHarness = scheduled ? 'claude' : 'codex';
  // Gateway models are offered for both: a chat takes the viewer's Codex catalog (#2266), a schedule its box's own
  // catalog (scopedVercel, Claude harness), so `vercel` keeps its default (on) for either.
  // Self-hosted's GLM runs only on a managed EC2 box (backend routes/projects.ts createProjectFor): an external box
  // can't take it, so the menu leaves it out and a stored pick falls back to a Claude model. Never for a schedule.
  const selfhostBox = chosenBox == null || chosenBox.kind === 'ec2';
  const modelOptions = useChatModelOptions({ codex: true, automation: scheduled, vercelHarness, vercelModels: scheduled ? scopedVercel.models : undefined, selfhost: !scheduled && selfhostBox });
  const [storedPick, setPicked] = useState<ChatModelId>(lastPick.model ?? last.model);
  const picked = parseChatModelId(storedPick, vercelHarness) ?? 'sonnet';
  const setModel = (id: ChatModelId) => {
    setPicked(id);
    // A pick changed after Send is the person's: the message must run on the model it was sent with otherwise.
    if (sendWhenPlaced) setSendModel(id);
    writeLastPick(browserStore(), { model: id });
  };
  // The last start's model while it is still offered: a Fireworks model shows once the menus load. A saved Gateway
  // pick restores as this harness's id (a chat's codex:, a schedule's vercel:).
  const lastPickModel = parseChatModelId(picked, vercelHarness) ?? 'sonnet';
  const modelAvailable = modelOptions.some(o => o.id === lastPickModel && !o.vercelDetails?.unavailableReason);
  // A box change can invalidate a Vercel pick, whether it was made here or restored from the last session. Keep it
  // visible so Send can't silently save a Sonnet schedule.
  const vercelPicked = isVercelModel(lastPickModel);
  // Only this box's catalog is a wait for Send: the viewer's own eligibility answer decides what is
  // offered, and must not hold a remembered pick hostage (or flash it to Sonnet meanwhile).
  const vercelSelectionLoading = scheduled && vercelPicked && scopedVercel.catalogPending;
  const unavailableVercelPick = scheduled && vercelPicked && !modelAvailable;
  // A Send waiting for Auto keeps the model the composer showed at Send, while the menu still offers it: the menu may
  // load a remembered pick while Auto checks, which would otherwise silently change what the message runs on (Devin).
  // A switch to a schedule, whose menu leaves GLM out, shows and runs the menu's model instead, so the two agree.
  const offered = (id: ChatModelId) => modelOptions.some(o => o.id === id && !o.vercelDetails?.unavailableReason);
  const model = sendModel !== null && offered(sendModel)
    ? sendModel
    : modelAvailable || (scheduled && vercelPicked && scopedVercel.pending) || unavailableVercelPick ? lastPickModel : 'sonnet';
  // Images for the first message, as an open chat's composer takes them (chat/useComposerAttachments.ts).
  // The box is not known yet, so they wait here and then with the queued message (chat/firstImages.ts);
  // a box that takes none says so at the send, and keeps the text.
  const filesOn = useFlag(FLAGS.chatFileAttachments, false);
  const takesImages = !scheduled && !isSelfhostModel(model) && chatModelTakesImages(model, modelOptions);
  const takesFiles = !scheduled && chatModelTakesFiles(model);
  const attachments = useComposerAttachments({
    pdfs: chatModelTakesPdfs(model), stageFiles: filesOn && takesFiles, preferUploads: isCodexModel(model),
    ...(takesImages || !takesFiles ? {} : { noImages: 'This model takes no images; pictures need a model with image support' }),
  });
  // What the first message sends: what was typed, then its text files (chat/chatTextFiles.ts).
  const firstMessage = withTextFiles(message, attachments.files);
  // How the session gets its code (pages/chat/CheckoutPicker.tsx): its own
  // clone, or a worktree of a project already on the chosen box with the same
  // repository. A choice that no longer applies falls back to the clone.
  // Picked for a box: with Runs on: Auto a pick holds on the box it was made for, and another box gets its own default.
  const [checkoutPick, setCheckoutPick] = useState<{ box: string | null; choice: string } | null>(() => backPicks?.checkout ?? kept?.checkout ?? null);
  const [worktreeBase, setWorktreeBase] = useState<WorktreeBase>(() => backPicks?.worktreeBase ?? kept?.worktreeBase ?? 'origin');
  // Only with chat-worktree-sessions-enabled; the server drops the fetch while it is off for the caller.
  const worktreeOn = useFlag(FLAGS.chatWorktreeSessions, false);
  // With Runs on: Auto, a worktree only on a box that is up: making one needs the box's agent there
  // (a parked box gets a new checkout, which waits for its agent).
  // Nor one woken while typing here (chat/composeWake.ts): the draft stays the new checkout it was while the box was
  // parked, so the box coming up doesn't swap it for a worktree with that checkout's own choices (Devin on #2246).
  // Only while Auto is still the choice: a box picked by hand afterwards is that pick's, with its checkouts.
  const worktreeBox = placementOn && (chosenBox?.status !== 'ready' || (selection === AUTO && chosenBox != null && composeWoke.has(chosenBox.id))) ? null : chosenBox;
  // A project's session is a worktree of the project's own checkouts there, not of any with the same repository.
  const worktreeOptions = useMemo(
    () => (scheduled || !worktreeOn ? []
      : userProject ? projectWorktreeTargets(userProject, projects, worktreeBox?.id ?? null)
      : worktreeTargets(pick, projects, worktreeBox?.id ?? null)),
    [scheduled, worktreeOn, userProject, pick, projects, worktreeBox],
  );
  // Auto's pick of an up box with the repository: a worktree of that checkout (from a fresh fetch, the base's default), not a clone.
  const autoCheckout = placementOn && selection === AUTO && worktreeBox
    ? placement.view?.boxes.find(b => b.instanceId === worktreeBox.id)?.checkoutProjectId ?? null
    : null;
  // A project on a box that is up with a checkout of it: a worktree of that checkout, wherever the box was chosen;
  // the newest when it has several. The choice stays under Options.
  const defaultCheckout = autoCheckout && worktreeOptions.some(p => p.id === autoCheckout) ? autoCheckout
    : userProject && worktreeOptions.length ? worktreeOptions[0].id : OWN_CLONE;
  const checkoutChoice = !placementOn ? checkoutPick?.choice ?? (userProject ? defaultCheckout : OWN_CLONE)
    : checkoutPick && checkoutPick.box === (worktreeBox?.id ?? null) ? checkoutPick.choice : defaultCheckout;
  const setCheckoutChoice = (choice: string) => setCheckoutPick({ box: worktreeBox?.id ?? null, choice });
  // An environment makes a project of its own repositories, never a worktree of another.
  const worktree: Project | null = environment ? null : worktreeOptions.find(p => p.id === checkoutChoice) ?? null;
  // A worktree is one repository's workstream: the extra repositories ticked
  // for a multi-repo project count for nothing there, the permission pick included.
  const ticked = worktree ? [] : more;
  // origin/<default> for a worktree: the project's default branch, else the
  // picked repository's (the same repository, worktreeTargets). A project
  // made from a pasted URL may know neither; then it starts off the checkout.
  // A checkout of several repositories has no one default to fetch (the server refuses a fetched one): off its checkout.
  const worktreeDefault = (p: Project): string | null => (p.layout === 'workspace' ? null
    : p.repoDefaultBranch || (pick.kind === 'listed' ? pick.defaultBranch || null : null));
  const worktreeStart: WorktreeBase = worktree && worktreeDefault(worktree) ? worktreeBase : 'checkout';
  // A worktree session picks its own permissions and orchestrator, and the drawer says which code it gets (WorktreePill).
  // Its Full access starts on where its checkout is trusted, unless Read only was last picked for the repository.
  // A checkout nobody trusted is read only here, as it is: New session never trusts a checkout, the session does.
  // An orchestrator press holds for that checkout (worktreeKey); a permission pick holds for that checkout and where
  // it starts (worktreePermissionKey), so a Full access picked for the checkout's own code never carries into a fresh
  // fetch, which starts as a fresh clone would (review on #1880).
  const worktreeKey = worktree ? `worktree:${worktree.id}` : '';
  const worktreePermissionKey = worktree ? `${worktreeKey}:${worktreeStart}` : '';
  // Its workstream's name: the session name if typed, else the message's first words.
  const worktreeNameFor = (typed: string | null) => worktree
    ? worktreeName(typed?.trim() || sessionWords(message) || fallbackName, worktree.workstreams.map(w => w.name))
    : null;
  const [busy, setBusy] = useState<StartStep | 'files' | null>(null);
  const [error, setError] = useState('');

  // An environment's model fields are a chat's; its first repository stands for it where one is named (trust, the name).
  const resolvedRepos = environment && environmentRepos?.id === environment.id ? environmentRepos : null;
  const environmentUrls = environment ? (resolvedRepos?.repos ?? []).map(r => githubRepoUrl(r.repo)) : null;
  const fields = environmentUrls
    ? (environmentUrls.length ? newChatCreateFields({ kind: 'pasted', url: environmentUrls[0] }, model) : null)
    : noRepoProject ? noRepoCreateFields(model) : newChatCreateFields(pick, model);
  const repoUrl = fields?.repoUrl ?? null;
  const workspaceRepos = fields && !environment ? selectionRepos({ pick, more: ticked }) : null;
  // What a new box is sized for: every repository of a multi-repo project (the server takes the largest), else the one;
  // an environment's box is sized by its one file instead.
  const sizeRepos = environment ? null : workspaceRepos ? workspaceRepos.map(r => r.url) : repoUrl;
  // The environment a size or disk pick belongs to. The restored name (a draft's, or the URL's) is here on the first
  // frame, before useEnvironments resolves it: keying on the resolved environment would let that first frame read the
  // remembered repository instead, and usePickFor would drop the pending restore as a pick for another repository.
  // Once this visit's own list has been read and does not name it (deleted or renamed since), the pick falls back to
  // its repository. A list cached from an earlier visit (useEnvironments' lastList) is no proof it is gone, so until
  // this visit's read answers, the restored name still keys the pick and its restore is kept.
  const environmentKey = environmentSelection ? (environment?.name ?? (environmentsRead ? '' : environmentName)) || null : null;
  const { sizes: boxSizes, disk: boxDisk } = useBoxSizes(boxChoice === NEW_BOX, sizeRepos, environmentKey);
  const [boxSize, setBoxSize] = useBoxSizePick(sizeRepos, environmentKey, kept?.size);
  // What Auto asks the pool about: the size picked, else the one preselected for the repository.
  const sizeForPlacement = boxSizes ? sizeToSend(boxSizes, boxSize) ?? boxSizes.defaultSize ?? null : null;
  useEffect(() => { setPlacementSize(sizeForPlacement); }, [sizeForPlacement]);
  // The new box's disk, beside its size: what the person typed, else the repository's diskGiB or the configured default (utils/boxDisk.ts).
  const [diskTyped, setDiskTyped] = useBoxDiskPick(sizeRepos, environmentKey, kept?.disk);
  const warmBoxReady = useWarmBoxReady(boxChoice === NEW_BOX && !!boxDisk);
  const environmentPool = useEnvironmentPool(boxChoice === NEW_BOX && environment?.visibility === 'shared' ? environment.id : null);
  // What New box makes, named in the drawer once its name, size or disk is changed; a launched one by its own name.
  const newBox = newBoxSummary({
    name: launched ? launched.name : boxName, defaultName: defaults.boxName,
    sizes: boxSizes, picked: boxSize, disk: boxDisk, typed: diskTyped,
  });
  // Every repository asks once, as the permission pill. It opens on the
  // choice last picked for that repository, else a company-org repository on
  // Full access and any other on Read only; a choice applies only to the
  // repository it was made on. The backend records Full access as the trust tick.
  const askTrust = environmentUrls ? environmentUrls.some(u => repoNeedsTrust(u)) : repoNeedsTrust(repoUrl);
  // Its repositories still being read: the pill holds its place, disabled, so it doesn't pop in once they come.
  const environmentResolving = !!environment && !resolvedRepos;
  // Several repositories start on Full access only when every one would on
  // its own, and a choice made for them holds only while the same ones are ticked.
  const selectionUrls = environmentUrls ?? [repoUrl, ...ticked.map(r => githubRepoUrl(r.fullName))];
  const selectionKey = noRepoProject && !environment ? `empty-project:${userProject.id}`
    : resolvedRepos ? resolvedRepos.repos.map(r => `${r.repo}@${r.branch ?? ''}`).join(' ')
    : selectionUrls.map(u => (u && repoKey(u)) ?? '').join(' ');
  const [trustChoice, setTrustChoice] = useState<{ key: string; checked: boolean } | null>(null);
  // An environment's repositories not read yet name none: Read only until they do, never Full access by default.
  // A shared environment's checkouts are anyone's to set, so neither a repository's owner nor
  // a pick remembered for it vouches for them: its session starts on Read only, and a choice holds per checkout.
  const startsTrusted = selectionUrls.length > 0 && !environment && selectionUrls.every(u => {
    const remembered = readPermissionPick(browserStore(), u);
    return remembered ? remembered === 'full' : repoStartsTrusted(u);
  });
  // A fresh empty checkout in the owner's project has no source code to trust.
  const emptyOwnerChat = noRepoProject && !environment && !worktree && !scheduled;
  const trustChecked = trustChoice?.key === selectionKey ? trustChoice.checked : startsTrusted || emptyOwnerChat;
  // From a fresh fetch it starts as a fresh clone would (startsTrusted: a company repository, or Full access remembered
  // for the repository), never on Full access by default: that tip's hooks and MCP config are new code nobody here has
  // looked at (Bugbot's security review). Off its checkout, the session's code is the checkout's, so it starts on the
  // checkout's own Full access unless Read only was last picked for the repository.
  const worktreeFull = worktree?.chatTrusted === true
    && (trustChoice?.key === worktreePermissionKey ? trustChoice.checked
      : worktreeStart === 'origin' ? startsTrusted : readPermissionPick(browserStore(), repoUrl) !== 'read');
  const fullAccess = worktree ? worktreeFull : askTrust && trustChecked;
  // The drawer's worktree pill, where Options offers a worktree: a press makes the session a new checkout, or a worktree
  // of the checkout Auto would pick (else the newest).
  const worktreePill: Project | null = worktreeOptions.length > 0 && fields && !environment
    ? worktree ?? worktreeOptions.find(p => p.id === defaultCheckout) ?? worktreeOptions[0]
    : null;
  // Act as an orchestrator: the box tells the chat's turns to use the opt-in
  // agent-orchestrator skill, out of the conversation (chat/newChat.ts).
  const [orchestrate, setOrchestrate] = useState(() => kept?.orchestrate === true);
  // A worktree session's own switch starts on its checkout's setting; a press holds for that checkout.
  const [worktreeOrchestrate, setWorktreeOrchestrate] = useState<{ key: string; on: boolean } | null>(null);
  const worktreeOrchestrates = worktreeOrchestrate?.key === worktreeKey && worktreeKey ? worktreeOrchestrate.on : worktree?.chatOrchestrator === true;
  const orchestrator = orchestratorOption({
    providerHasSkill: !isSelfhostModel(model) && !!PROVIDERS[isCodexModel(model) ? CODEX_CHAT_PROVIDER : CHAT_PROVIDER_ID]?.orchestratorSkill,
    scheduled,
    trusted: worktree ? worktreeFull : askTrust ? trustChecked : true,
    // A box of yours with termag setup off has no skill to use.
    setupOff: isSetupOff(launched ?? chosenBox),
  });
  // Read only off a trusted checkout can be given full access later from the session, so a press of the orchestrator
  // made before Read only was picked is kept for then (backend sessionChoiceColumns), not dropped. Read only from a
  // fresh fetch is so for good, so there is nothing to keep it for.
  const orchestratorKept = !!worktree && orchestrator === 'needs-trust' && worktreeStart === 'checkout'
    && worktree?.chatTrusted === true && !worktreeFull;
  // A worktree's typed name goes through worktreeName, which makes any text a valid workstream name.
  const nameError = !worktree && name && !PROJECT_NAME_RE.test(name) ? 'Letters, digits, - and _ only' : '';
  const boxError = boxChoice === NEW_BOX && !launched && boxName && !isValidBoxName(boxName) ? BOX_NAME_ERROR : '';
  const diskError = boxChoice === NEW_BOX && !launched ? diskInputError(boxDisk, diskTyped) : null;
  // The schedule as /preview read it: no box is launched for a schedule the
  // API would refuse (too frequent, unreadable).
  const scheduleOk = !scheduled || (draftCron(draft) !== null && !!draft.timezone && !!message.trim() && scheduleCheck.valid);
  // An automation's tier is the permission pill: Full access is the owner's
  // trust tick (the full tier sets chatTrustedAt), Read only runs read-only.
  const scheduleTier: AutomationDraft['tier'] = askTrust ? (trustChecked ? 'full' : 'read') : draft.tier;
  const environmentWait = environment && !environmentUrls?.length && !busy
    ? (resolvedRepos?.error ?? `Reading ${environment.name}…`) : '';
  // With projects on and none picked (still loading, or the person has none yet): Send waits for one.
  const projectWait = projectMode && !userProject && !busy
    ? (userProjects.kind === 'loading' ? 'Loading your projects…' : 'Pick a project, or start from a repository') : '';
  const whyNot = environmentWait || projectWait || startBlocker({
    busy: !!busy, hasRepo: fields !== null, name: worktree ? worktreeNameFor(nameEdit) ?? '' : name, nameError,
    spacesReady: spaceUse.ready, spaceError: spaceUse.error,
    boxReady: !!launched || boxChoice !== NEW_BOX, boxName, boxError: boxError || (diskError ? `Disk: ${diskError}` : ''),
  }) || (chosenBox && !chosenBoxUp && !busy
    ? (wakeFailedId === chosenBox.id ? `${chosenBox.name} didn't wake up: pick it again to retry, or pick another box`
      // Auto's asleep pick isn't woken while composing; a schedule needs its box up, so a pick of it wakes it.
      : scheduled && selection === AUTO && canStartBox(chosenBox) && wakingId !== chosenBox.id ? `A schedule needs its box up: pick ${chosenBox.name} to wake it, or pick another box`
      : `Waiting for ${chosenBox.name} to wake up`)
    : '')
    // Auto still checking your boxes holds nothing: Send goes once it knows where (sendWhenPlaced).
    || (boxChoice !== NEW_BOX && boxChoice !== AUTO && !chosenBox && !busy ? `${missingBox?.name ?? 'That box'} isn't available right now: pick it again or another box` : '')
    || (scheduleOk || busy ? '' : 'Pick a schedule the runs can keep, and say what each run should do')
    || (vercelSelectionLoading && !busy ? 'Checking Vercel models for this box…' : '')
    || (unavailableVercelPick && !busy ? 'This box does not offer the selected Vercel model. Choose another model or box.' : '')
    // A Gateway automation runs on claude-chat's Vercel backend, not as a Codex chat: no Full tier or Full access needed.
    || (scheduled && isCodexModel(model) && scheduleTier !== 'full' ? 'Codex needs Full access with automatic tool review. Choose Full access or a Claude model.' : '')
    || (!scheduled && isVercelModel(model) && !fullAccess ? 'Vercel AI Gateway needs Full access. Enable it or choose another model.' : '')
    || (scheduled && workspaceRepos && !busy ? 'A scheduled run works in one repository: untick the others' : '')
    || (scheduled && environment && !busy ? "A schedule doesn't take an environment yet: pick its repository instead" : '')
    || (scheduled && noRepoProject && !busy ? 'A scheduled run works in a repository: pick a project with one' : '')
    // A new checkout of a project with several repositories is a multi-repo create, which the server refuses while
    // multi-repo projects are off for the person (a worktree of a checkout it has still works).
    || (userProject && userProject.repos.length > 1 && !multiRepoOn && !worktree && !busy
      ? `${userProject.name} has several repositories, which aren't on for you: pick another project, or start from a repository` : '')
    || (scheduled && (attachments.images.length || attachments.files.length || attachments.boxFiles.length) && !busy ? 'A scheduled run takes no attachments: remove them' : '')
    // A schedule's prompt is the automation's, which the create route caps (routes/automations.ts MAX_PROMPT): say it
    // here, before a box is provisioned, not after.
    || (scheduled && message.length > MAX_AUTOMATION_PROMPT && !busy
      ? `A schedule's prompt is up to ${MAX_AUTOMATION_PROMPT.toLocaleString('en-US')} characters: shorten it, or make it a chat` : '')
    || (!scheduled && !busy ? chatAttachmentsRefusal(model, attachments, modelOptions) ?? '' : '')
    || (attachments.preparing && !busy ? 'Getting the attachments ready to send' : '')
    || (!scheduled && !busy ? messageTooLong(firstMessage) ?? '' : '');
  // A plain chat still needs a message to send, just without a written hint.
  // Attachments alone are a first message too, as in an open chat.
  const hasAttachments = (takesImages && attachments.images.length > 0) || (takesFiles && (attachments.files.length > 0 || attachments.boxFiles.length > 0));
  const messageMissing = !busy && !scheduled && !message.trim() && !hasAttachments;
  const canStart = !busy && !blocked && !whyNot && !messageMissing;

  // This visit's draft, kept as it changes (chat/newChatDraft.ts): only what was picked or typed here. The URL's own
  // ?project=, ?environment= and ?schedule= choose this visit but are not picks, so a visit that leaves one as the URL
  // gave it keeps the stored choice rather than writing it away: a later plain /new still finds it. The stored choices
  // followed are the ones this visit has left, not `kept` (the mount snapshot): a field the visit changed since (a
  // restored schedule turned off, say) must not be brought back by a later same-page URL navigation.
  const sizeKey = boxPickKey(sizeRepos, environmentKey);
  const scheduleNow = scheduleDraftOf(draft);
  const urlProject = projectParam !== null && projectChoice === null && !fromRepository;
  const urlEnvironment = params.has('environment') && environmentName === environmentParam;
  const urlSchedule = params.has('schedule') && !scheduleChosen && schedulePicked === scheduleParam;
  // ?project= and ?environment= name the repositories a new box is sized for, but choose no size or disk: a visit that
  // leaves them as the URL gave them keeps the stored picks, as it does the project, environment and schedule.
  const urlSize = urlProject || urlEnvironment;
  const draftNow: NewChatDraft = {
    message, project: urlProject ? storedDraft.current?.project ?? null : projectChoice,
    fromRepository: urlProject ? storedDraft.current?.fromRepository ?? false : fromRepository,
    more: morePicked,
    environment: urlEnvironment ? storedDraft.current?.environment ?? null : environmentName || null,
    box: boxPicked, name: nameEdit, boxName: boxEdit, checkout: checkoutPick, worktreeBase, orchestrate,
    scheduled: urlSchedule ? storedDraft.current?.scheduled ?? null : schedulePicked ? true : null,
    schedule: JSON.stringify(scheduleNow) === JSON.stringify(scheduleDraftOf(newScheduleDraft())) ? null : scheduleNow,
    size: boxSize ? { for: sizeKey, value: boxSize }
      : (urlSize || sizeKey === null) ? storedDraft.current?.size ?? null : null,
    disk: diskTyped !== null ? { for: sizeKey, value: diskTyped }
      : (urlSize || sizeKey === null) ? storedDraft.current?.disk ?? null : null,
  };
  const draftText = serializeNewChatDraft(draftNow);
  // The draft a Send was accepted with: never written again (a render after the Send would bring it back), until it changes.
  const sentDraft = useRef<{ text: string | null } | null>(null);
  useEffect(() => {
    if ((user?.id ?? null) !== draftOwner) return;
    if (sentDraft.current) {
      if (sentDraft.current.text === draftText) return;
      sentDraft.current = null;
    }
    storedDraft.current = draftNow;
    writeNewChatDraft(browserStore(), draftOwner, draftNow);
  }, [draftText]); // eslint-disable-line react-hooks/exhaustive-deps
  /** The existing flow took this Send: its draft is done with. A failed start brings its message back by its own way. */
  function dropDraft() {
    sentDraft.current = { text: draftText };
    clearNewChatDraft(browserStore(), draftOwner);
  }

  // A new repository renames the session and the box after it again, and is
  // what the next New session opens on as soon as it is picked: a pasted URL
  // only once it reads as a repository, so a half-typed one never is.
  function choosePick(next: RepoPick) {
    setPick(next);
    setMore([]);
    if (next.kind === 'listed' || (next.kind === 'pasted' && repoKey(next.url))) {
      rememberStartPick(browserStore(), { pick: next });
    }
    setNameEdit(null);
    setBoxEdit(null);
    setError('');
  }

  // A tick in the repository menu. The session is named after the first repository, so only a new first one renames it.
  function toggleMore(repo: ListedPick) {
    const next = toggleRepo({ pick, more }, repo);
    setMore(next.more);
    if (next.pick === pick) return;
    setPick(next.pick);
    if (next.pick.kind === 'listed') rememberStartPick(browserStore(), { pick: next.pick });
    setNameEdit(null);
    setBoxEdit(null);
    setError('');
  }

  function chooseBox(choice: string) {
    setBoxChoice(choice);
    setError('');
    const box = ownBoxes.find(b => b.id === choice);
    if (!box || !canStartBox(box) || wakingId === box.id) return;
    setWakingId(box.id);
    setWakeFailedId(null);
    instancesApi.start(box.id)
      .then(r => {
        // Starting now, whatever the next list says: the feed keeps polling a
        // starting box, and canStartBox no longer offers a second start.
        boxFeed.upsert({ ...box, status: r?.status ?? 'starting' });
        return boxFeed.reload();
      })
      .catch(err => {
        setWakeFailedId(box.id);
        setError(apiError(err, `Could not wake ${box.name}`));
      })
      .finally(() => setWakingId(w => (w === box.id ? null : w)));
  }

  // Wake your box while you type (chat/composeWake.ts, box-wake-on-action-enabled): Runs on: Auto's parked pick of
  // your own boxes is started a moment after you click into the message or type, so it's on its way up by Send. New
  // box claims nothing until Send. A start that's refused says nothing here: Send wakes the box again (withBoxWake).
  useComposeWake(
    messageRef,
    tried => composeWakeTarget({ on: wakeOnAction && placementOn, auto: selection === AUTO, scheduled, box: chosenBox, waking: wakingId, tried }),
    box => {
      // In flight as a pick's start is, so a pick of the same box meanwhile asks nothing again (chooseBox).
      setWakingId(box.id);
      setComposeWoke(prev => new Set([...prev, box.id]));
      instancesApi.start(box.id)
        .then(r => { boxFeed.upsert({ ...box, status: r?.status ?? 'starting' }); return boxFeed.reload(); })
        .catch(err => console.warn(`[NEW-SESSION] couldn't wake ${box.name} while composing: ${apiError(err, 'refused')}`))
        .finally(() => setWakingId(w => (w === box.id ? null : w)));
    },
    visit,
  );

  /**
   * With Runs on: Auto, once a session exists: a hot box it was started on
   * leaves a note in its transcript (never a gate), and a parked one it woke
   * is read again, so the session narrates the wake from the box's new state.
   */
  function noteSessionPlaced(projectId: string, ws: string, onBox: Instance | null) {
    if (!placementOn || !onBox) return;
    const note = placement.view ? hotBoxNote(placement.view.boxes.find(b => b.instanceId === onBox.id), placement.view) : null;
    if (note) writeHotBoxNotice(browserStore(), `${projectId}|${ws}`, note);
    if (WAKEABLE_STATUSES.includes(onBox.status)) void boxFeed.reload();
  }

  // Send while Auto is still checking your boxes: it goes as soon as Auto knows where (never a hold on Send).
  useEffect(() => {
    if (!sendWhenPlaced || boxChoice === AUTO || vercelSelectionLoading) return;
    // The model Send went with, before the wait ends: it is the one the message runs on.
    const sentModel = sendModel;
    setSendModel(null);
    // Auto can land on a box that can't run the model Send was pressed with (GLM runs only on a managed EC2 box).
    // A chat Send is refused rather than sent on a different model silently (Devin). A send that became a schedule
    // goes on with the model its menu shows — GLM isn't one there, and startSchedule drops its backend — so the
    // composer and the automation agree (Devin/Cursor).
    const runModel = scheduled ? model : sentModel;
    if (isSelfhostModel(runModel) && chosenBox != null && chosenBox.kind !== 'ec2') {
      setError('GLM runs only on your managed EC2 box. Pick a managed box, or choose another model, then send again.');
      return;
    }
    void start(undefined, true);
  }, [sendWhenPlaced, boxChoice, vercelSelectionLoading]); // eslint-disable-line react-hooks/exhaustive-deps

  async function start(e?: React.FormEvent, placed = false) {
    e?.preventDefault();
    if (!canStart || !fields) return;
    // Taken once: a second Send while Auto checks does nothing (the effect below sends it once Auto knows where).
    if (sendWhenPlaced && !placed) return;
    if (boxChoice === AUTO) { setSendModel(model); return; }
    // Never a new box for a chosen one that is missing (whyNot holds Send for it too).
    if (boxChoice !== NEW_BOX && !chosenBox) return;
    dictation.detach();
    setError('');
    setRepoOpen(false);
    setModelOpen(false);
    setPermissionOpen(false);
    closeProjectMenu();
    dismissSpaceMenu();
    if (scheduled) { await startSchedule(); return; }
    // A session moves at once to its own starting page (chat/sessionStart.ts, pages/chat/SessionStart.tsx), which
    // shows the message and the steps and becomes the session when its create answers: never a wait here under a
    // "Starting…" line. Not with images or files attached: they live in this page until the session holds them, so a
    // way back from the starting page would lose them. Those wait here, as before.
    if (!hasAttachments) {
      // The way back opens New session as this Send was made: the picks made here, and the environment it used as
      // ?environment= (which environmentName reads; the environment itself seeds useEnvironments' list). Nothing else
      // from the URL New session opened on, whose defaults the picks may have changed since (Devin on #2250).
      const back = new URLSearchParams();
      if (environment) back.set('environment', environment.name);
      // The project only as this Send used it. With none (from a repository, or the projects not read), Back opens on
      // the repository picker (fromRepository), never on a project this Send didn't use (Devin on #2250). From an
      // environment, the mode stays as it was, for when the environment is cleared.
      const picks: LauncherPicks = { box: boxPicked, project: userProject?.id ?? null, fromRepository: environment ? fromRepository : !userProject, name: nameEdit, boxName: boxEdit, checkout: checkoutPick, worktreeBase };
      const id = beginSessionStart({
        owner: user?.id ?? '', title: worktree ? worktreeNameFor(nameEdit) ?? 'session' : name, message: firstMessage, newBox: !chosenBox && !launched,
        backTo: back.toString() ? `/new?${back.toString()}` : '/new',
        restore: { picks, ...(environment ? { environment } : {}) },
      }, runSessionWith({ box: null }));
      dropDraft();
      if (message.trim()) recordTypedChatCommand(message, 'new');
      navigate(sessionStartHref(id));
      return;
    }
    try {
      const to = await runSessionWith({ box: null })(step => setBusy(step));
      dropDraft();
      navigate(chatHref(to.projectId, to.workstream), to.state ? { state: to.state } : undefined);
    } catch (err) {
      showStartFailure(err);
    }
  }

  /**
   * What a start that failed asks of this page: its words, and what to change (GitHub to connect, a project archived
   * meanwhile, an environment's repositories read again, a box that failed to launch). From a failed Send here, or
   * from the starting page's Back to New session, which brings the start's failure along.
   */
  function showStartFailure(err: unknown) {
    const message = (err as Error)?.message || 'Could not start the session';
    const opts: StartFailure = err instanceof StartError ? err.opts : {};
    applyStartFailure({ message, effect: opts.effect, launched: opts.launched, project: opts.project });
  }
  // A start the starting page sent back here: its failure, said and acted on once for this visit.
  const startBackApplied = useRef<string | null>(null);
  useEffect(() => {
    const f = startBack?.startFailure;
    if (!f || typeof f.message !== 'string' || startBackApplied.current === visit) return;
    startBackApplied.current = visit;
    applyStartFailure({ message: f.message, effect: f.effect, launched: f.launched, project: typeof f.project === 'string' ? f.project : undefined });
  }, [visit]); // eslint-disable-line react-hooks/exhaustive-deps
  function applyStartFailure(f: { message: string; effect?: StartFailure['effect']; launched?: StartFailure['launched']; project?: string }) {
    setBusy(null);
    // The box it launched is New box's now, picked, so Auto never sends the next Send to another (Devin on #2250).
    if (f.launched && f.effect !== 'box-failed') { setLaunched(f.launched as unknown as Instance); setBoxChoice(NEW_BOX); }
    if (f.effect === 'github') { setGate('blocked'); return; }
    setError(f.message);
    if (f.effect === 'box-failed') { setLaunched(null); void boxFeed.reload(); }
    if (f.effect === 'environment') setEnvironmentReads(n => n + 1);
    if (f.effect === 'project-changed' || f.effect === 'project-gone') {
      userProjects.reload();
      // Changed: the same project, read again, so the next Send sends its repositories as they are now.
      // Archived or gone: the menu opens to pick another.
      if (f.effect === 'project-changed' && f.project) setProjectChoice(f.project);
      if (f.effect === 'project-gone') { setProjectChoice(null); setProjectOpen(true); }
    }
  }

  /** The space this start uses and the box it runs on: a new box launched for it, once, if none was chosen. */
  async function prepareBox(report: (s: StartStep) => void, made: { box: Instance | null }): Promise<{ space: string | null; box: Instance }> {
    report('space');
    let space: string | null;
    try {
      space = await spaceUse.prepare();
    } catch (err) {
      throw new StartError((err as Error).message, { back: true });
    }
    let box = chosenBox ?? launched ?? made.box;
    if (!box) {
      report('box');
      noteAddBoxClick();
      try {
        const r = await instancesApi.create(boxName, 'ec2', { size: sizeToSend(boxSizes, boxSize), diskGiB: diskToSend(boxDisk, diskTyped), repo: sizeRepos, environment: environment?.name });
        if (r.claimed) noteBoxClaimed(r.instance.id);
        boxFeed.upsert(r.instance);
        box = r.instance;
        // A box launched for an attempt is reused by its retry, here or from the starting page.
        made.box = box;
        setLaunched(box);
      } catch (err) {
        const code = (err as { response?: { data?: { code?: string } } })?.response?.data?.code;
        if (code === 'github-required') throw new StartError('Connect GitHub first: every session runs on its own box, and termag needs your GitHub token to launch one.', { back: true, effect: 'github' });
        throw new StartError(apiError(err, 'Could not launch a box'), startRetry(err));
      }
    }
    try {
      // Still the step it's on (a new box's, or getting ready): the grant is quick, and the steps never go back.
      await spaceUse.grant(space, box.id);
    } catch (err) {
      throw new StartError((err as Error).message, { back: true });
    }
    return { space, box };
  }

  async function startSchedule() {
    if (!fields) return;
    let space: string | null;
    let box: Instance;
    try {
      ({ space, box } = await prepareBox(step => setBusy(step), { box: null }));
    } catch (err) {
      showStartFailure(err);
      return;
    }
    setBusy('chat');
    try {
      // A selfhost backend is a chat's box, not a pick an automation carries (automationModelBody
      // agrees), and the automation routes take only Claude's, Fireworks', Codex's and Vercel's.
      const scheduleWire = isCodexModel(model) || isVercelModel(model) ? chatModelWire(model) : null;
      const scheduleBackend = scheduleWire?.backend;
      const scheduleModel =
        scheduleWire ? { model: scheduleWire.model, ...(scheduleBackend && scheduleBackend !== 'selfhost' ? { backend: scheduleBackend } : {}) }
          : fields.backend && fields.backend !== 'selfhost' ? { backend: fields.backend, model: fields.model } : {};
      const created = await automationsApi.create({
        name, instanceId: box.id,
        repoUrl: fields.repoUrl,
        defaultBranch: fields.defaultBranch,
        replaySessionId: await replaySessionId(),
        // A notes choice belongs to a project-mode create only: a repository or environment one sends neither it nor userProjectId.
        ...draftBody({ ...draft, prompt: message, ...(automationsRework && projectMode ? {} : { notes: undefined }) }),
        claudeModel: fields.claudeModel,
        ...scheduleModel,
        // The full tier is the owner's trust tick (it sets chatTrustedAt): a
        // repository left on Read only runs read-only.
        tier: scheduleTier,
        // With the simple UI's automation pages, the space picked is the automation's: it is listed there (chat/automationPlaces.ts).
        ...(simpleAutomations && space ? { spaceName: space } : {}),
        // Where it lives: the drawer's project is the automation's, and its notes go where the dialog says.
        ...(automationsRework && projectMode ? { userProjectId: userProject?.id ?? null, notes: draft.notes ?? defaultNotesFor(!!userProject, user?.myFilesOnBoxes !== false) } : {}),
      });
      noteProjectCreated(created.project.id, box.id);
      dropDraft();
      // A parked box its create woke: read again, so the automation's page shows it waking.
      if (WAKEABLE_STATUSES.includes(box.status)) void boxFeed.reload();
      // An automation runs at the default effort, but the next New session keeps the one picked.
      writeLastStart(browserStore(), { pick, space, model, effort });
      // A run-less automation is listed only from the shared automations list: reload it too, not wait for its poll.
      await Promise.all([reloadProjects().catch(() => {}), reloadAutomations()]);
      navigate(simpleAutomations ? automationHref(created.project.id) : `/labs/automations/${encodeURIComponent(created.project.id)}`);
    } catch (err) {
      if (isBoxFailedRefusal(err)) {
        applyStartFailure({ message: 'The box failed to launch. Start again to launch another.', effect: 'box-failed' });
      } else {
        applyStartFailure({ message: apiError(err, 'Could not create the automation') });
      }
    }
  }

  /**
   * A session's start, from the space to the session made: a clone (a new checkout), or a worktree of a checkout
   * there. It reports each step and answers where the session is; a failure is a StartError that says whether the same
   * start can be asked again (retry) or New session has to change something first (back, with what in `effect`). It
   * reads this page's picks as they were at Send, so it runs the same from the starting page once this page has gone.
   */
  function runSessionWith(made: { box: Instance | null }) {
    const run = runSessionSteps(made);
    return async (report: (s: StartStep) => void): Promise<StartTarget> => {
      try {
        return await run(report);
      } catch (err) {
        // A failure with a box this start launched carries it: Back to New session keeps it for the next Send
        // (launched), whether or not the start could also be retried, never launching another (Bugbot on #2250).
        if (err instanceof StartError && made.box && err.opts.effect !== 'box-failed') {
          throw new StartError(err.message, { ...err.opts, launched: made.box as unknown as StartFailure['launched'] });
        }
        throw err;
      }
    };
  }

  /** Uploads picked files to the session's actual Space, then hands off its first message. */
  async function handOffOpeningMessage(projectId: string, workstream: string, boxId: string, workstreamId?: string, spaceId?: string | null): Promise<StartTarget> {
    const target = { projectId, workstream };
    const key = queueKey(projectId, workstream);
    let body = firstMessage;
    let draftError: string | null = null;
    if (attachments.boxFiles.length) {
      setBusy('files');
      const space = spaceId ? spacesApi.list().then(r => r.spaces.find(sp => sp.id === spaceId) ?? null).catch(() => null) : null;
      // A new box's Project Files grant arrives on its agent hello, after this create (backend services/projectFiles.ts
      // grantOnHello): until the box is ready the missing grant is pending, not a refusal, so wait for it before
      // falling back to the box's smaller checkout limit (Devin on #2837).
      const liveGrant = async (name: string): Promise<boolean> => {
        try { return boxHasLiveGrant(name, await spacesApi.boxes(name), boxId); }
        catch { return false; }
      };
      const waitForGrant = async (name: string): Promise<boolean> => {
        // A cold box's agent hello, which carries the grant, can arrive a poll or two after it reports ready: past
        // ready, keep checking for a short while before falling back to the box's smaller limit (Cursor on #2837).
        let readyChecks = 0;
        for (let tries = 0; tries < 100; tries++) {
          if (await liveGrant(name)) return true;
          const status = boxFeed.getSnapshot().find(b => b.id === boxId)?.status;
          // Gone for good, or ready for a while and its hello's grant still isn't there: the box keeps the file.
          if (status === 'failed' || status === 'terminated' || status === 'quarantined') return false;
          if (status === 'ready' && ++readyChecks > 10) return false;
          await new Promise(resolve => setTimeout(resolve, 3000));
        }
        return false;
      };
      const reaches = space ? space.then(async view => (view ? waitForGrant(view.name) : false)) : null;
      // Ask for a project reload at most once every ten readiness polls (~30 s) while the just-created project is
      // absent: often enough to retry a reload that failed, or a list read that never applied, without a reload on
      // every three-second poll (Cursor on #2837).
      let projectReloadPolls = 0;
      const { kept, errors } = await attachments.uploadStaged((file, waiting, progress) => keepChatFile(file, waiting, p => progress?.(p), {
        space, boxReaches: reaches ? () => reaches : undefined,
        current: name => spacesApi.get(name).then(r => r.space), workstreamId: workstreamId ?? projectId,
        toSpace: uploadSpaceFile,
        toBox: (f, onWait) => waitForChatFile({
          ready: () => chatApi.turnStatus(projectId, workstream),
          put: () => chatApi.putFile(projectId, workstream, f),
          waiting: onWait,
          // The status route answers from a stored transcript while the box is offline, so the box's own live status
          // is what holds the bytes back until it can take them (Cursor on #2837).
          up: () => boxTakesFiles(boxFeed.getSnapshot().find(b => b.id === boxId)?.status),
          // Read the project list as it is now: a just-created project is often absent until a reload, so ask for one
          // when it isn't there yet. The next poll then sees a failed setup and fails fast rather than retrying until
          // the wait times out (Cursor on #2837).
          never: () => {
            const p = projectsNow.current.find(p => p.id === projectId);
            if (!p && projectReloadPolls++ % 10 === 0) void reloadProjects().catch(() => {});
            return chatNeverUpMessage(p?.setupStatus, p?.setupError, boxFeed.getSnapshot().find(b => b.id === boxId)?.status);
          },
        }),
        origin: window.location.origin, base: import.meta.env.BASE_URL ?? '/',
      }));
      body = withTextFiles(message, attachments.files, kept);
      if (errors.length) draftError = `${errors.join('. ')}. Attach the missing files again, then send the draft.`;
      else draftError = messageTooLong(body);
    }
    // Store the media before the message so the queue always knows what it needs to send.
    holdFirstImages(browserStore(), key, attachments.images);
    // A draft handed to the chat in navigation state is cleared on mount: keep it under the chat's own key too, so a
    // reload before sending keeps the prompt and the files that did upload (Devin on #2837).
    if (draftError) {
      writeDraft(storage(), `${projectId}|${workstream}`, body);
      return { ...target, state: { draft: body, draftError } };
    }
    const first = queuedFirstText(browserStore(), key, body, attachments.images.length);
    if (first == null || !writeQueued(browserStore(), key, first)) {
      writeDraft(storage(), `${projectId}|${workstream}`, body);
      return { ...target, state: { draft: body } };
    }
    handOffFirstMessage(projectId, workstream, reloadProjects);
    if (workstream === 'main' && message.trim() && hasAttachments) recordTypedChatCommand(message, 'new');
    return target;
  }

  function runSessionSteps(made: { box: Instance | null }) {
    return async (report: (s: StartStep) => void): Promise<StartTarget> => {
      const { space, box } = await prepareBox(report, made);
      report('chat');
      if (worktree) return startWorktree(worktree, space, box.id);
      try {
        const body = {
          instanceId: box.id,
          // A GPT model's session is Codex's from its start (codex-chat, backend routes/projects.ts, chat-codex-enabled).
          initialAgent: { enabled: true, provider: fields!.provider ?? CHAT_PROVIDER_ID, ...(fields!.backend || fields!.provider ? { ...(fields!.backend ? { backend: fields!.backend } : {}), model: fields!.model } : {}) },
          replaySessionId: await replaySessionId(),
          // The checkouts it was read as (and any Full access given for): the server holds the create to them, since an ask
          // of the project runs them without asking whenever it comes (Bugbot, #985).
          // A project's own repositories as it keeps them (an ssh URL stays ssh), not as the pick reads them.
          ...(environment ? { environment: environment.name, environmentRepos: checkoutsPin(resolvedRepos?.repos ?? []) }
            : (userProject && projectCreateRepos(userProject))
              || (workspaceRepos ? { repos: workspaceRepos } : { repoUrl: fields!.repoUrl, defaultBranch: fields!.defaultBranch })),
          claudeModel: fields!.claudeModel,
          chatTrusted: askTrust && trustChecked,
          ...(orchestrate && orchestrator === 'available' ? { chatOrchestrator: true } : {}),
          // The chat belongs to the space it was started in, or to none, for good (backend services/chatSpace.ts).
          // With no pill (project-files-enabled) and the project named, an explicit none: the server pins the session to
          // its project's files at the create, or with none to no space, never leaving it for a box's first grant. A
          // repository's or an environment's create names no project: the server finds it and gives the session its
          // Project files after the create, which a space fixed now would block, so it sends nothing.
          ...(spaceUse.show || (spaceUse !== spaceStep && userProject) ? { chatSpace: space } : {}),
          // The project it starts in: the checkout is one of it.
          ...(userProject ? { userProjectId: userProject.id } : {}),
        };
        let project: Project | null = null;
        try {
          project = await projectsApi.create({ name, ...body });
        } catch (err) {
          // A project's checkout name is New session's to choose, so a name another checkout holds is tried again with
          // the next suffix — from a repository start too, whose name Runs on: Auto chose. An archived checkout's
          // refusal arrives as checkout_name_taken from a create that names its project and as archived-name-taken
          // from one that doesn't (which a project's create never brings back either); a name taken meanwhile, or a
          // multi-repo one the insert finds live, is checkout_name_taken. The taken set holds no archived names, so a
          // retry can meet a second refusal; each try's name is taken for the next, until a create succeeds or the
          // suffixes run out. The base is the one the auto-naming suffixed (defaults), so a repository's own digits
          // are never read as a counter.
          const nameConflict = (e: unknown) => ['checkout_name_taken', 'archived-name-taken'].includes(apiCode(e) ?? '');
          if (!nameConflict(err)) throw err;
          const base = nameEdit?.trim() || defaults.projectBase;
          let attempted = name;
          for (let tries = 0; !project && tries < 4; tries++) {
            const next = nextCheckoutName(base, attempted, projects.map(p => p.name));
            attempted = next;
            try {
              project = await projectsApi.create({ name: next, ...body });
            } catch (retryErr) {
              if (!nameConflict(retryErr)) throw retryErr;
            }
          }
          if (!project) throw err;
        }
        noteProjectCreated(project.id, box.id);
        noteSessionPlaced(project.id, 'main', box);
        // With no space pill a session picked none: the remembered space (New automation's default) stays as it was.
        writeLastStart(browserStore(), { pick, space: spaceUse === spaceStep ? space : last.space ?? null, model, effort });
        // The first message goes from the session's view, at this effort (chat/useChatEffort.ts).
        writeEffortPick(`${project.id}|main`, effort);
        // Project files can be set after the main workstream was inserted. Read the final row for uploads.
        const main = attachments.boxFiles.length
          ? await workstreamsApi.list(project.id).then(rows => rows.find(w => w.name === 'main')).catch(() => project.workstreams?.find(w => w.name === 'main'))
          : null;
        const target = await handOffOpeningMessage(project.id, 'main', box.id, main?.id, main?.spaceId);
        await reloadProjects().catch(() => {});
        // Its tab goes in the space it was started in (the sidebar groups a chat by its own space).
        if (space) simple?.items.open({ kind: 'chat', projectId: project.id, workstream: 'main' }, null);
        return target;
      } catch (err) {
        if (isBoxFailedRefusal(err)) {
          made.box = null;
          throw new StartError('The box failed to launch. Start again to launch another.', { back: true, effect: 'box-failed' });
        }
        const code = apiCode(err) ?? '';
        if (userProject && ['user_project_archived', 'user_project_not_found', 'user_project_repos_mismatch'].includes(code)) {
          // Archived (or changed) elsewhere since the list was read: say so, and New session reads the projects again.
          throw new StartError(code === 'user_project_repos_mismatch'
            ? `${userProject.name}'s repositories changed since this page read them. Check them and send again.`
            : `${userProject.name} was ${code === 'user_project_archived' ? 'archived' : 'removed'}. Pick another project.`,
          { back: true, effect: code === 'user_project_repos_mismatch' ? 'project-changed' : 'project-gone', project: userProject.id });
        }
        if (code === 'environment_repos_changed') throw new StartError(apiError(err, 'Could not start the session'), { back: true, effect: 'environment' });
        throw new StartError(startFailureText(err, 'Could not start the session'), startRetry(err));
      }
    };
  }

  // A worktree of an existing project: a new workstream, from origin/<default>
  // fetched now or off the project's checkout as the full UI's Branch off…
  // does. Off the checkout it runs with the project's permissions; from a
  // fetch, with the permission picked here (fullAccess), Full access only on a
  // trusted project. A box too old to make a person's fetched tree refuses
  // (backend createWorkstreamFor). The first message waits in the
  // workstream's own queue.
  async function startWorktree(project: Project, space: string | null, boxId: string): Promise<StartTarget> {
    const wsName = worktreeNameFor(nameEdit) ?? 'session';
    const branch = worktreeDefault(project);
    try {
      // The chat belongs to the space it was started in, as a clone's does (backend services/chatSpace.ts).
      const inSpace = spaceUse.show || spaceUse !== spaceStep ? { chatSpace: space } : {};
      // Its own pick: Read only is kept on the session where its checkout is trusted
      // (one nobody trusted holds it read only already, until it is trusted from the session), and the orchestrator
      // is sent only when pressed away from the checkout's setting, read only off the checkout included (it waits for
      // the session's full access). Nothing here trusts a checkout.
      const session = worktree ? {
        readOnly: project.chatTrusted === true && !worktreeFull,
        ...((orchestrator === 'available' || orchestratorKept) && worktreeOrchestrates !== (project.chatOrchestrator === true)
          ? { orchestrator: worktreeOrchestrates } : {}),
      } : null;
      const ws = await workstreamsApi.create(project.id, {
        ...(worktreeStart === 'origin' && branch
          ? { name: wsName, baseRef: `origin/${branch}`, fetch: { remoteBranch: branch, fullAccess }, ...inSpace, newSession: true }
          : { name: wsName, ...inSpace, newSession: true }),
        ...(session ? { session } : {}),
      });
      // Its first message goes from its own view, on the model and at the effort picked here.
      noteSessionPlaced(project.id, ws.name, worktreeBox);
      writeModelPick(`${project.id}|${ws.name}`, model);
      writeEffortPick(`${project.id}|${ws.name}`, effort);
      writeLastStart(browserStore(), { pick, space, model, effort });
      const target = await handOffOpeningMessage(project.id, ws.name, boxId, ws.id, ws.spaceId);
      await reloadProjects().catch(() => {});
      return target;
    } catch (err) {
      throw new StartError(startFailureText(err, `Could not start a worktree of ${project.name}`), startRetry(err));
    }
  }

  if (blocked) {
    return (
      <NewChatFrame>
        <div className="chat-compose">
          <h2>Connect GitHub first</h2>
          <p>Every session runs on its own box, and termag needs your GitHub token to launch one and check your repository out there.</p>
          <Link className="btn-primary" to="/settings?from=chat">Connect GitHub in Settings</Link>
        </div>
      </NewChatFrame>
    );
  }

  const sendLabel = sendWhenPlaced ? 'Finding a box'
    : busy === 'space' ? 'Setting up the space'
    : busy === 'box' ? 'Launching a box'
    : busy === 'files' ? 'Uploading attachments'
    : busy === 'chat' ? (scheduled ? 'Creating' : 'Starting')
    : scheduled ? 'Create automation' : 'Send';

  return (
    <NewChatFrame composerResize={composerResize}>
      <form ref={rootRef} className="chat-compose chat-new-card" onSubmit={e => void start(e)} {...((takesImages || takesFiles) && !busy ? attachments.dropHandlers(() => messageRef.current?.focus()) : {})}>
        {attachments.dragging && <div className="chat-drop-overlay" aria-hidden="true">Drop files to attach</div>}
        {/* No projects at all: what a project is and the two ways to start, instead of an empty menu. */}
        {firstProject && <FirstProject onCreated={projectMade} disabled={!!busy} />}
        {/* One sentence that wraps as text: the repository and its "?" are one unbreakable piece (chat.css). */}
        {!firstProject && <div className="chat-launch-ask">
        {fields || environment ? 'What are we doing in ' : 'What are we doing? '}
        <span className="chat-launch-subject">
        {environment ? (
          <span className="chat-launch-environment" title={environment.name}>{environment.name}</span>
        ) : projectMode ? (
        <ProjectPicker
          state={userProjects}
          selected={userProject}
          // Picked, the next thing to do is say what to do there: the cursor goes to the message once the menu has closed.
          onSelect={p => {
            rememberProject(p.id);
            // An explicit pick is the draft's project too, even one the URL already opened: an older draft must not win later.
            if (projectChoice !== p.id) setProjectChoice(p.id);
            if (p.id === userProject?.id) return;
            setNameEdit(null); setBoxEdit(null); setCheckoutPick(null); setError(''); focusMessageSoon();
          }}
          onFromRepository={() => { setFromRepository(true); setRepoOpen(true); setError(''); }}
          // + New project: listed at once and picked; Send makes its first checkout on the box Runs on picked.
          onCreated={projectMade}
          multiRepo={multiRepoOn}
          open={projectOpen}
          onOpenChange={open => { setProjectOpen(open); if (open) { setRepoOpen(false); setModelOpen(false); setPermissionOpen(false); dismissSpaceMenu(); } }}
          disabled={!!busy}
        />
        ) : (
        <RepoPicker
          pick={pick}
          onPick={choosePick}
          empty={!fields}
          open={repoOpen}
          onOpenChange={open => { setRepoOpen(open); if (open) { setModelOpen(false); setPermissionOpen(false); dismissSpaceMenu(); } }}
          more={ticked}
          onToggle={multiRepoOn && !worktree ? toggleMore : undefined}
          // From a repository…: back to the projects, while they're there to go back to.
          back={fromRepository && userProjects.kind === 'ready' ? { label: 'Your projects', onBack: () => { setFromRepository(false); setRepoOpen(false); setProjectOpen(true); } } : undefined}
        />
        )}
        {(fields || environment) && <span className="chat-launch-q" aria-hidden="true">?</span>}
        </span>
        </div>}
        {/* Projects that couldn't be read: today's repository picker, and Send works as it always has (the server files the session under a project). */}
        {projectsOn && userProjects.kind === 'failed' && !environment && (
          <div className={`${LP_THEME} chat-launch-project-note`} role="status">
            Couldn't load your projects; pick a repository.
            <Button variant="minimal" size="small" onPress={() => userProjects.reload()}>Try again</Button>
          </div>
        )}
        {/* What it clones, on screen before Send whatever the permission: an ask of the project runs them unprompted. */}
        {resolvedRepos?.repos.length ? <EnvironmentCheckouts repos={resolvedRepos.repos} className="chat-launch-checkouts" /> : null}

        {/* The composer and its drawer, with no gap between them: the drawer tucks under the composer. */}
        <div className="chat-launch-composer">
        <div className="chat-compose-box" {...refDrop.handlers} data-ref-drop={refDrop.over || undefined}>
          <ComposerImages images={attachments.images} files={attachments.files} boxFiles={attachments.boxFiles} onRemove={attachments.remove} disabled={!!busy} />
          <textarea
            ref={messageRef}
            className="chat-compose-input"
            // LaunchPad has no resizable textarea; use the browser's native resize grip.
            style={composerResize ? { resize: 'vertical', overflow: 'auto', flex: '0 0 auto' } : undefined}
            value={message}
            // A run's prompt is the automation's (up to 20,000 characters, routes/automations.ts); a chat message's
            // room is a message's, roomier for a GPT pick whose long paste stays text (textMax).
            onChange={e => { dictation.onEdit(); setMessage(e.target.value.slice(0, textMax)); }}
            onPaste={(takesImages || takesFiles) && !busy ? attachments.onPaste : undefined}
            onKeyDown={e => {
              if (dictation.onKeyDown(e)) return;
              // Enter sends a chat; an automation's prompt is a document, and the send arrow creates it.
              if (scheduled || !isSendKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) return;
              e.preventDefault();
              void start();
            }}
            placeholder={scheduled ? 'What each run should do. It starts on a fresh branch, with notes from earlier runs.' : `What should ${chatAgentName(model, modelOptions) ?? 'it'} do?`}
            aria-label="Message"
            rows={4}
          />
          <div className="chat-compose-bar">
            <div className="chat-compose-pills">
            <ModelPicker
              model={model}
              options={modelOptions}
              vercelBox={vercelBox}
              onChange={setModel}
              effort={scheduled ? null : effort}
              onEffortChange={setEffort}
              open={modelOpen}
              onOpenChange={open => { setModelOpen(open); if (open) { scopedVercel.reload(); setRepoOpen(false); setPermissionOpen(false); closeProjectMenu(); dismissSpaceMenu(); } }}
            />
            {/* Permissions and the orchestrator: beside the model where the bar has room, else a
                row of their own above it (chat.css, the composer bar's container query). */}
            <div className="chat-compose-extras">
            {worktree ? (
              <PermissionPicker
                value={worktreeFull ? 'full' : 'read'}
                onChange={choice => {
                  setTrustChoice({ key: worktreePermissionKey, checked: choice === 'full' });
                  // Remembered for the repository, where fresh fetches and clones start (startsTrusted): Read only from
                  // either start, but Full access only from a fresh fetch, where it is a choice about new code. Off the
                  // checkout it is about code already on the box, so it never becomes the default for new code.
                  if (choice === 'read' || worktreeStart === 'origin') writePermissionPick(browserStore(), repoUrl, choice);
                }}
                open={permissionOpen}
                onOpenChange={open => { setPermissionOpen(open); if (open) { setRepoOpen(false); setModelOpen(false); closeProjectMenu(); dismissSpaceMenu(); } }}
                worktree={{
                  checkout: worktree.name, project: userProject?.name ?? null, trusted: worktree.chatTrusted === true,
                  fetched: worktreeStart === 'origin', branch: worktreeDefault(worktree),
                }}
                disabled={!!busy}
              />
            ) : (askTrust || environmentResolving) && (
              <PermissionPicker
                value={trustChecked ? 'full' : 'read'}
                onChange={choice => {
                  setTrustChoice({ key: selectionKey, checked: choice === 'full' });
                  // Remembered for the picker's one repository; an environment's choice is for its checkouts alone.
                  if (ticked.length === 0 && !environment) writePermissionPick(browserStore(), repoUrl, choice);
                }}
                open={permissionOpen}
                onOpenChange={open => { setPermissionOpen(open); if (open) { setRepoOpen(false); setModelOpen(false); closeProjectMenu(); dismissSpaceMenu(); } }}
                checkouts={resolvedRepos?.repos.map(r => (r.branch ? `${r.repo} at ${r.branch}` : r.repo))}
                scheduled={scheduled}
                disabled={!!busy || environmentResolving}
              />
            )}
            {orchestrator !== 'hidden' && (
              <OrchestratorToggle
                on={worktree ? worktreeOrchestrates : orchestrate}
                onChange={on => (worktree ? setWorktreeOrchestrate({ key: worktreeKey, on }) : setOrchestrate(on))}
                state={orchestrator}
                scope={worktree ? 'session' : 'checkout'}
                kept={orchestratorKept && worktreeOrchestrates}
                disabled={!!busy}
              />
            )}
            </div>
            </div>
            <div className="chat-compose-actions">
            {(takesImages || takesFiles) && <ComposerAttach onFiles={files => { void attachments.attach(files); }} disabled={!!busy} className="chat-compose-mic chat-compose-attach" />}
            <DictationButton dictation={dictation} disabled={!!busy} className="chat-compose-mic" />
            {/* Shows once there is a message, and stays while the session starts. */}
            {(message.trim() || hasAttachments || busy) && (
              <button type="submit" className="chat-compose-send" aria-label={sendLabel} disabled={!canStart || sendWhenPlaced} aria-describedby={whyNot ? 'chat-new-why' : undefined}>
                <SendIcon />
              </button>
            )}
            </div>
          </div>
        </div>
        <LaunchDrawer
          forAutomation={scheduled}
          boxes={drawerBoxes}
          boxChoice={boxChoice}
          onBoxChoice={chooseBox}
          placement={placementOn ? {
            view: placement.view, failed: placement.failed, onRetry: placement.retry, selection,
            repoWords: userProject ? `has ${userProject.name}` : repoWordsFor(placementRepos),
            // A type the repository's requirements matched is never in the pool, which holds presets only.
            // So is one whose size's own ask failed: the pool's answer for it isn't known (useBoxPlacement sizeStale).
            newBoxCold: placement.sizeStale || (!!boxSizes && (boxSize ?? preselectedSize(boxSizes)) === REPO_DEFAULT),
          } : null}
          wakingId={wakingId}
          newBox={newBox}
          disabled={!!busy}
          // After a launched box's project was refused, the retry keeps that box; the session name stays editable.
          boxLocked={!!launched}
          space={spaceUse.pending ? (
            // Spaces still loading: the trigger holds its place, disabled, so nothing shifts when they come.
            <SpacePicker {...spaceUse.pickerProps} disabled menuEpoch={spaceMenuEpoch} onOpen={() => {}} />
          ) : spaceUse.show ? (
            <SpacePicker
              {...spaceUse.pickerProps}
              // A space is remembered once picked; a new one only once the session makes it.
              onChange={next => {
                spaceUse.pickerProps.onChange(next);
                if (next.kind !== 'new') rememberStartPick(browserStore(), { space: next.kind === 'existing' ? next.name : null });
              }}
              error={spaceUse.error}
              disabled={!!busy}
              menuEpoch={spaceMenuEpoch}
              onOpen={() => { setRepoOpen(false); setModelOpen(false); setPermissionOpen(false); closeProjectMenu(); }}
            />
          ) : null}
          // Offered with no environment too (its dialog's New environment makes one from here), unless environment selection is off.
          environment={environmentSelection ? (
            <EnvironmentSelect
              environments={environments}
              value={environment?.name ?? null}
              onChange={name => { setEnvironmentName(name ?? ''); setNameEdit(null); setBoxEdit(null); setError(''); }}
              disabled={!!busy || !!launched}
              // The space's epoch: what closes its dialog (a menu opening, a send) closes this one too.
              menuEpoch={spaceMenuEpoch}
              onOpen={() => { setRepoOpen(false); setModelOpen(false); setPermissionOpen(false); closeProjectMenu(); }}
            />
          ) : null}
          // Which code the session gets, at the drawer's far left.
          worktreePill={worktreePill ? (
            <WorktreePill
              worktree={worktree?.name ?? null}
              target={worktreePill.name}
              of={userProject ? userProject.name : repoTriggerLabel(pick)}
              fetchedFrom={worktree && worktreeStart === 'origin' ? `origin/${worktreeDefault(worktree)}` : null}
              onSwitch={() => setCheckoutChoice(worktree ? OWN_CLONE : worktreePill.id)}
              disabled={!!busy}
            />
          ) : null}
          checkout={worktreeOptions.length > 0 && fields && !environment ? (
            <CheckoutPicker
              choice={worktree ? worktree.id : OWN_CLONE}
              onChoice={setCheckoutChoice}
              base={worktreeStart}
              onBase={setWorktreeBase}
              targets={worktreeOptions}
              defaultBranchOf={worktreeDefault}
              repoName={userProject ? userProject.name : repoTriggerLabel(pick)}
              disabled={!!busy}
              onOpen={() => { setRepoOpen(false); setModelOpen(false); setPermissionOpen(false); closeProjectMenu(); dismissSpaceMenu(); }}
            />
          ) : null}
          schedule={automationsOn ? (
            <SchedulePicker
              scheduled={scheduled}
              onScheduledChange={chooseSchedule}
              draft={{ ...draft, prompt: message, tier: scheduleTier }}
              onDraftChange={changeScheduleDraft}
              check={scheduleCheck}
              tierElsewhere={askTrust}
              boxes={ownBoxes}
              // Auto names no box: placement may still pick another (Bugbot, #2312).
              boxName={selection === AUTO ? null : chosenBox?.name ?? (boxChoice === NEW_BOX ? boxName : null)}
              {...(automationsRework && projectMode ? { projectName: userProject?.name ?? null } : {})}
              disabled={!!busy}
              onOpen={() => { setRepoOpen(false); setModelOpen(false); setPermissionOpen(false); closeProjectMenu(); dismissSpaceMenu(); }}
            />
          ) : null}
          newBoxName={
            <label className="chat-new-field chat-launch-new-field">
              <span>Name</span>
              <input value={launched ? launched.name : boxEdit ?? defaults.boxName} disabled={!!launched} onChange={e => setBoxEdit(e.target.value)} aria-label="Box name" />
              {boxError && <span className="chat-new-error">{boxError}</span>}
              {/* A pooled environment's box: a stopped one with its setup run starts. */}
              {!launched && poolHasBox(environmentPool) && <span className="chat-new-hint">{POOL_READY_HINT}</span>}
            </label>
          }
          newBoxSize={!launched && (boxSizes || boxDisk)
            ? <>
              {boxSizes && <BoxSizeSelect options={boxSizes} picked={boxSize} onPick={setBoxSize} disabled={!!busy} className="chat-launch-new-size" />}
              {boxDisk && <BoxDiskInput disk={boxDisk} typed={diskTyped} onType={setDiskTyped} warmBoxReady={warmBoxReady} disabled={!!busy} className="chat-launch-new-disk" />}
            </>
            : null}
          sessionName={
            <label className="chat-new-field">
              <span>Session name</span>
              <input value={nameEdit ?? worktreeNameFor(null) ?? defaults.projectName} onChange={e => setNameEdit(e.target.value)} />
              {nameError && <span className="chat-new-error">{nameError}</span>}
            </label>
          }
        />
        </div>
        <DictationNote dictation={dictation} className="chat-compose-status" />
        {(takesImages || takesFiles) && attachments.note && <div className="chat-compose-error" role="status">{attachments.note}</div>}

        {/* Why Send is disabled: only once there is a message to send. */}
        {whyNot && (message.trim() || hasAttachments || attachments.images.length > 0 || attachments.files.length > 0 || attachments.boxFiles.length > 0 || scheduled) && <span className="chat-compose-why" id="chat-new-why">{whyNot}</span>}
        {sendWhenPlaced && !busy && <div className="chat-compose-status" role="status">Finding a box…</div>}
        {stillStarting && !busy && !sendWhenPlaced && (
          <div className="chat-compose-status" role="status">
            {stillStarting.title || 'A session'} is still starting. <LpLink onPress={() => navigate(sessionStartHref(stillStarting.id))}>Open it</LpLink>
          </div>
        )}
        {busy && <div className="chat-compose-status" role="status">{busy === 'space' ? 'Setting up the space…' : busy === 'box' ? 'Launching a box…' : busy === 'files' ? 'Uploading attachments…' : scheduled ? 'Creating…' : 'Starting…'}</div>}
        {error && <div className="chat-compose-error" role="alert">{error}</div>}
        {refDrop.note && <div className="chat-compose-error" role="status">{refDrop.note}</div>}
      </form>
    </NewChatFrame>
  );
}
