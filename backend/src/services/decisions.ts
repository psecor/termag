export const MAX_DECISIONS_BYTES = 1024 * 1024;

export const DECISION_STATUSES = [
  'open',
  'approved',
  'overridden',
  'superseded',
  'moot',
  'escalated',
] as const;

export type DecisionStatus = typeof DECISION_STATUSES[number];
export type DecidedBy = 'agent' | 'user' | 'person';
export type DecisionReversibility = 'yes' | 'no' | 'costly';

export interface DecisionFrontMatter {
  pr: number;
  repo: string;
  branch: string;
  thread: string;
}

export interface Decision {
  id: string;
  title: string;
  status: DecisionStatus;
  decidedBy: DecidedBy;
  decidedByModel?: string;
  reversible: DecisionReversibility;
  affects: string;
  logged: string;
  context: string;
  options: string[];
  choice: string;
  ifOverridden: string;
  supersededBy?: string;
  revised?: string;
  note?: string;
  source: string;
}

export interface DecisionsDocument {
  pr: number;
  repo: string;
  branch: string;
  thread: string;
  entries: Decision[];
  readonly preamble: string;
}

export interface DecisionStatusUpdate {
  status: DecisionStatus;
  note?: string;
  supersededBy?: string;
  revised?: string;
}

interface ParsedMetadata {
  status: DecisionStatus;
  decidedBy: DecidedBy;
  decidedByModel?: string;
  reversible: DecisionReversibility;
  affects: string;
  logged: string;
  supersededBy?: string;
  revised?: string;
  note?: string;
}

interface SourceLine {
  text: string;
  start: number;
  end: number;
}

export class DecisionsParseError extends Error {
  readonly line?: number;

  constructor(message: string, line?: number) {
    super(line === undefined ? message : `${message} (line ${line})`);
    this.name = 'DecisionsParseError';
    this.line = line;
  }
}

const HEADING_PATTERN = /^## (D-\d{3,})[ \t]+(.+?)[ \t]*$/;
const METADATA_PATTERN = /^[-*][ \t]+([a-z][a-z-]*):[ \t]*(.*?)[ \t]*$/;
const SECTION_NAMES = ['Context', 'Options', 'Choice', 'If overridden'] as const;
const STATUS_SET = new Set<string>(DECISION_STATUSES);

function sourceLines(markdown: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  while (start < markdown.length) {
    const newline = markdown.indexOf('\n', start);
    const end = newline === -1 ? markdown.length : newline + 1;
    const text = markdown.slice(start, newline === -1 ? markdown.length : newline);
    lines.push({ text: text.endsWith('\r') ? text.slice(0, -1) : text, start, end });
    start = end;
  }
  return lines;
}

function parseFrontMatter(lines: SourceLine[]): DecisionFrontMatter {
  if (lines[0]?.text.trim() !== '---') {
    throw new DecisionsParseError('Decisions markdown must start with YAML-like front matter', 1);
  }
  const closing = lines.findIndex((line, index) => index > 0 && line.text.trim() === '---');
  if (closing === -1) {
    throw new DecisionsParseError('Decisions front matter is missing its closing ---', 1);
  }

  const values = new Map<string, { value: string; line: number }>();
  for (let index = 1; index < closing; index += 1) {
    const text = lines[index].text.trim();
    if (!text || text.startsWith('#')) continue;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(text);
    if (!match) {
      throw new DecisionsParseError(`Malformed front matter entry "${text}"`, index + 1);
    }
    if (values.has(match[1])) {
      throw new DecisionsParseError(`Duplicate front matter field "${match[1]}"`, index + 1);
    }
    values.set(match[1], { value: match[2].trim(), line: index + 1 });
  }

  const prField = values.get('pr');
  if (!prField || !/^[1-9]\d*$/.test(prField.value)) {
    throw new DecisionsParseError('Front matter pr must be a positive integer', prField?.line ?? 1);
  }
  const pr = Number(prField.value);
  if (!Number.isSafeInteger(pr)) {
    throw new DecisionsParseError('Front matter pr is too large', prField.line);
  }
  const repo = values.get('repo')?.value;
  const branch = values.get('branch')?.value;
  const thread = values.get('thread')?.value;
  if (!repo || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo)) {
    throw new DecisionsParseError('Front matter repo must be owner/repo in lowercase', repo ? values.get('repo')!.line : 1);
  }
  if (!branch) throw new DecisionsParseError('Front matter branch is required');
  if (!thread) throw new DecisionsParseError('Front matter thread is required');

  return { pr, repo, branch, thread };
}

function parseMetadata(lines: SourceLine[], id: string): { metadata: ParsedMetadata; next: number } {
  const values = new Map<string, { value: string; line: number }>();
  let index = 0;
  while (index < lines.length) {
    const match = METADATA_PATTERN.exec(lines[index].text);
    if (!match) {
      if (lines[index].text.trim() && values.size > 0) break;
      if (lines[index].text.trim() && values.size === 0) {
        throw new DecisionsParseError(`${id} metadata must start with a status bullet`, index + 1);
      }
      if (values.size > 0) break;
      index += 1;
      continue;
    }
    if (values.has(match[1])) {
      throw new DecisionsParseError(`${id} has duplicate metadata "${match[1]}"`, index + 1);
    }
    values.set(match[1], { value: match[2], line: index + 1 });
    index += 1;
  }

  const required = ['status', 'decided-by', 'reversible', 'affects', 'logged'];
  for (const field of required) {
    if (!values.has(field)) throw new DecisionsParseError(`${id} is missing metadata "${field}"`);
  }
  const status = values.get('status')!.value;
  if (!STATUS_SET.has(status)) {
    throw new DecisionsParseError(`${id} has invalid status "${status}"`, values.get('status')!.line);
  }
  const decidedByValue = values.get('decided-by')!.value;
  const decidedByMatch = /^(agent|user|person)(?: \((.*)\))?$/.exec(decidedByValue);
  const decidedByModel = decidedByMatch?.[2]?.trim() || undefined;
  if (!decidedByMatch || (decidedByMatch[1] !== 'agent' && decidedByMatch[2] !== undefined) || (decidedByMatch[2] !== undefined && !decidedByModel)) {
    throw new DecisionsParseError(`${id} decided-by must be agent, user, or person; only agent may name a model`, values.get('decided-by')!.line);
  }
  const decidedBy = decidedByMatch[1] as DecidedBy;
  const reversible = values.get('reversible')!.value;
  if (reversible !== 'yes' && reversible !== 'no' && reversible !== 'costly') {
    throw new DecisionsParseError(`${id} reversible must be yes, no, or costly`, values.get('reversible')!.line);
  }
  const logged = values.get('logged')!.value;
  if (!logged) throw new DecisionsParseError(`${id} logged must not be empty`, values.get('logged')!.line);

  return {
    metadata: {
      status: status as DecisionStatus,
      decidedBy,
      decidedByModel,
      reversible,
      affects: values.get('affects')!.value,
      logged,
      supersededBy: values.get('superseded-by')?.value || undefined,
      revised: values.get('revised')?.value || undefined,
      note: values.get('note')?.value || undefined,
    },
    next: index,
  };
}

function sectionHeader(line: string): { name: string; inline: string | null } | null {
  const match = /^\*\*(Context|Options|Choice|If overridden)\.\*\*([ \t]+.*)?$/.exec(line.trim());
  return match ? { name: match[1], inline: match[2]?.trim() || null } : null;
}

function parseSections(lines: SourceLine[], id: string): Pick<Decision, 'context' | 'options' | 'choice' | 'ifOverridden'> {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of lines) {
    const header = sectionHeader(line.text);
    if (header) {
      if (sections.has(header.name)) throw new DecisionsParseError(`${id} has duplicate ${header.name} section`);
      sections.set(header.name, header.inline ? [header.inline] : []);
      current = header.name;
    } else if (current) {
      sections.get(current)!.push(line.text);
    } else if (line.text.trim()) {
      throw new DecisionsParseError(`${id} has unexpected text before its Context section: "${line.text.trim()}"`);
    }
  }
  for (const name of SECTION_NAMES) {
    if (!sections.has(name)) throw new DecisionsParseError(`${id} is missing its ${name} section`);
  }

  const body = (name: string) => (sections.get(name) ?? []).join('\n').trim();
  const optionLines = sections.get('Options') ?? [];
  const options: string[] = [];
  let option: string[] | null = null;
  for (const line of optionLines) {
    const match = /^[ \t]*\d+\.[ \t]+(.*)$/.exec(line);
    if (match) {
      if (option) options.push(option.join('\n').trim());
      option = [match[1]];
    } else if (option) {
      option.push(line);
    } else if (line.trim()) {
      throw new DecisionsParseError(`${id} Options must be a numbered list`);
    }
  }
  if (option) options.push(option.join('\n').trim());
  if (options.length === 0) throw new DecisionsParseError(`${id} Options must contain at least one numbered item`);

  return {
    context: body('Context'),
    options,
    choice: body('Choice'),
    ifOverridden: body('If overridden'),
  };
}

export function parseDecisions(markdown: string, expectedPr?: number | string, expectedRepo?: string): DecisionsDocument {
  if (typeof markdown !== 'string') throw new DecisionsParseError('Decisions markdown must be a string');
  if (Buffer.byteLength(markdown, 'utf8') > MAX_DECISIONS_BYTES) {
    throw new DecisionsParseError(`Decisions markdown exceeds the ${MAX_DECISIONS_BYTES}-byte limit`);
  }
  const lines = sourceLines(markdown);
  const frontMatter = parseFrontMatter(lines);
  if (expectedPr !== undefined && String(frontMatter.pr) !== String(expectedPr).replace(/^#/, '')) {
    throw new DecisionsParseError(`Decisions belong to PR ${frontMatter.pr}, not ${expectedPr}`);
  }
  if (expectedRepo !== undefined && frontMatter.repo.toLowerCase() !== expectedRepo.toLowerCase()) {
    throw new DecisionsParseError(`Decisions belong to repository ${frontMatter.repo}, not ${expectedRepo}`);
  }

  const headings = lines
    .map((line, index) => ({ line, index, match: HEADING_PATTERN.exec(line.text) }))
    .filter((entry): entry is typeof entry & { match: RegExpExecArray } => entry.match !== null);
  const ids = new Set<string>();
  const decisions: Decision[] = [];
  for (let headingIndex = 0; headingIndex < headings.length; headingIndex += 1) {
    const { line, index, match } = headings[headingIndex];
    const end = headings[headingIndex + 1]?.line.start ?? markdown.length;
    const source = markdown.slice(line.start, end);
    const id = match[1];
    if (ids.has(id)) throw new DecisionsParseError(`Duplicate decision ${id}`, index + 1);
    ids.add(id);
    const entryLines = sourceLines(source);
    const metadata = parseMetadata(entryLines.slice(1), id);
    const decision: Decision = {
      id,
      title: match[2],
      ...metadata.metadata,
      ...parseSections(entryLines.slice(1 + metadata.next), id),
      source,
    };
    Object.defineProperty(decision, 'source', { value: source, enumerable: false });
    decisions.push(decision);
  }

  const document: DecisionsDocument = {
    ...frontMatter,
    entries: decisions,
    preamble: markdown.slice(0, headings[0]?.line.start ?? markdown.length),
  };
  Object.defineProperty(document, 'preamble', {
    value: markdown.slice(0, headings[0]?.line.start ?? markdown.length),
    enumerable: false,
  });
  return document;
}

export function serializeDecisions(document: DecisionsDocument): string {
  if (document.entries.length === 0) return document.preamble;
  return document.preamble + document.entries.map(decision => decision.source).join('');
}

export function updateDecisionsThread(markdown: string, thread: string, expectedPr?: number | string, expectedRepo?: string): string {
  if (!thread || /[\r\n]/.test(thread)) throw new DecisionsParseError('Decision thread must be a non-empty single-line value');
  parseDecisions(markdown, expectedPr, expectedRepo);
  const lines = sourceLines(markdown);
  const closing = lines.findIndex((line, index) => index > 0 && line.text.trim() === '---');
  const line = lines.slice(1, closing).find(candidate => /^[ \t]*thread:/.test(candidate.text));
  if (!line) throw new DecisionsParseError('Front matter thread is required');
  const raw = markdown.slice(line.start, line.end);
  const updated = line.text.replace(/^([ \t]*thread:)[ \t]*.*$/, (_match, prefix: string) => `${prefix} ${thread}`)
    + raw.slice(line.text.length);
  return markdown.slice(0, line.start) + updated + markdown.slice(line.end);
}

export function updateDecisionStatus(
  markdown: string,
  id: string,
  status: DecisionStatus,
  options?: Omit<DecisionStatusUpdate, 'status'>,
  expectedPr?: number | string,
  expectedRepo?: string,
): string;
export function updateDecisionStatus(
  markdown: string,
  id: string,
  update: DecisionStatusUpdate,
  expectedPr?: number | string,
  expectedRepo?: string,
): string;
export function updateDecisionStatus(
  markdown: string,
  id: string,
  statusOrUpdate: DecisionStatus | DecisionStatusUpdate,
  optionsOrExpectedPr?: Omit<DecisionStatusUpdate, 'status'> | number | string,
  expectedPr?: number | string,
  expectedRepo?: string,
): string {
  let update: DecisionStatusUpdate;
  let expected: number | string | undefined;
  let expectedRepository: string | undefined;
  if (typeof statusOrUpdate === 'string') {
    const options = typeof optionsOrExpectedPr === 'object' ? optionsOrExpectedPr : {};
    update = { status: statusOrUpdate, ...options };
    expected = typeof optionsOrExpectedPr === 'object' ? expectedPr : optionsOrExpectedPr;
    expectedRepository = expectedRepo;
  } else {
    update = statusOrUpdate;
    expected = optionsOrExpectedPr as number | string | undefined;
    expectedRepository = expectedPr as string | undefined;
  }
  const document = parseDecisions(markdown, expected, expectedRepository);
  const decision = document.entries.find(candidate => candidate.id === id);
  if (!decision) throw new DecisionsParseError(`Unknown decision ${id}`);
  if (!STATUS_SET.has(update.status)) throw new DecisionsParseError(`Invalid decision status "${update.status}"`);
  if (update.supersededBy !== undefined && !/^D-\d{3,}$/.test(update.supersededBy)) {
    throw new DecisionsParseError('supersededBy must be a decision id such as D-003');
  }
  if ((update.note !== undefined && /[\r\n]/.test(update.note))
    || (update.revised !== undefined && /[\r\n]/.test(update.revised))) {
    throw new DecisionsParseError('Decision note and revised metadata must be single-line values');
  }

  const start = markdown.indexOf(decision.source, document.preamble.length);
  const entryLines = sourceLines(decision.source);
  const metadataLines = entryLines.slice(1);
  const metadata = parseMetadata(metadataLines, id);
  const updates = new Map<string, string>([['status', update.status]]);
  if (update.note !== undefined) updates.set('note', update.note);
  if (update.supersededBy !== undefined) updates.set('superseded-by', update.supersededBy);
  if (update.revised !== undefined) updates.set('revised', update.revised);

  const newline = decision.source.includes('\r\n') ? '\r\n' : '\n';
  const updatedLines = metadataLines.slice(0, metadata.next).map(line => {
    const raw = decision.source.slice(line.start, line.end);
    const match = METADATA_PATTERN.exec(line.text);
    if (!match || !updates.has(match[1])) return raw;
    const value = updates.get(match[1])!;
    updates.delete(match[1]);
    return line.text.replace(METADATA_PATTERN, () => `- ${match[1]}: ${value}`) + raw.slice(line.text.length);
  });
  for (const [field, value] of updates) updatedLines.push(`- ${field}: ${value}${newline}`);
  const metadataStart = entryLines[1].start;
  const metadataEnd = metadata.next < metadataLines.length
    ? metadataLines[metadata.next].start
    : decision.source.length;
  const entry = decision.source.slice(0, metadataStart)
    + updatedLines.join('')
    + decision.source.slice(metadataEnd);
  return markdown.slice(0, start) + entry + markdown.slice(start + decision.source.length);
}

const REVIEW_RANK: Record<DecisionStatus, number> = {
  escalated: 0,
  open: 1,
  overridden: 2,
  approved: 3,
  superseded: 4,
  moot: 5,
};

export function sortDecisionsForReview(decisions: Decision[]): Decision[] {
  return decisions
    .map((decision, index) => ({ decision, index }))
    .sort((a, b) => REVIEW_RANK[a.decision.status] - REVIEW_RANK[b.decision.status]
      || b.decision.logged.localeCompare(a.decision.logged)
      || a.index - b.index)
    .map(({ decision }) => decision);
}

export function filterDecisions(decisions: Decision[], statuses: DecisionStatus[]): Decision[] {
  const wanted = new Set(statuses);
  return decisions.filter(decision => wanted.has(decision.status));
}

function tableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

export function generateDecisionsTable(document: DecisionsDocument): string {
  const rows = sortDecisionsForReview(document.entries).map(decision => {
    const cells = [
      decision.id,
      decision.title,
      decision.status,
      decision.decidedBy,
      decision.reversible,
      decision.affects,
      decision.logged,
    ];
    return `| ${cells.map(value => tableCell(value)).join(' | ')} |`;
  });
  return `Decisions for PR #${document.pr}\n\n`
    + '| Decision | Title | Status | Decided by | Reversible | Affects | Logged |\n'
    + '| --- | --- | --- | --- | --- | --- | --- |\n'
    + rows.join('\n');
}

export const generatePRTable = generateDecisionsTable;
