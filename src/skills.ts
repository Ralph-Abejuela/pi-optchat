import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stripFrontmatter, type SlashCommandInfo } from '@earendil-works/pi-coding-agent';

const SKILL_PREFIX = 'skill:';
/** Pi's skill name grammar (`validateName` in Pi's `core/skills.ts`): lowercase letters, digits and hyphens. */
const SKILL_TOKEN = /(?<=^|\s)\/skill:([a-z0-9][a-z0-9-]*)(?![\w-])/g;
/** Fenced code blocks (3+ backticks or tildes on a line) and inline backtick spans, so code naming `/skill:foo` is skipped. */
const CODE_SPAN = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[ \t]*(?=\n|$)|$)|(`+)[^\n]*?\2/gm;
/** Leading `<cite>` / `<comment>` head produced by `optchat-app`: quoted `/skill:` tokens inside citations must not load skills. */
const CITE_HEAD = /^(?:<cite(?: zoom="[\d+]+")?(?:\/>|>[\s\S]*?<\/cite>)(?:\r?\n<comment>[\s\S]*?<\/comment>)?(?:\r?\n)?)+/;
/** One expanded `<skill>` block, matching Pi's `_expandSkillCommand` / `parseSkillBlock`. */
const SKILL_BLOCK = /<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n|$)/y;

export interface ParsedSkillBlocks {
  names: string[];
  body: string;
}

/** Ranges of fenced code blocks and inline backtick spans in `text`. */
function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const match of text.matchAll(CODE_SPAN)) ranges.push([match.index, match.index + match[0].length]);
  return ranges;
}

/** All `/skill:<name>` occurrences in `text` after any leading `<cite>`/`<comment>` head and outside code spans, in order. */
function findSkillTokens(text: string): string[] {
  const head = CITE_HEAD.exec(text)?.[0];
  const prose = head ? text.slice(head.length) : text;
  const afterSpace = !head || /\s$/.test(head);
  const skipped = codeRanges(prose);
  const names: string[] = [];
  for (const match of prose.matchAll(SKILL_TOKEN)) {
    const start = match.index;
    if (start === 0 && !afterSpace) continue;
    if (skipped.some(([from, to]) => start >= from && start < to)) continue;
    names.push(match[1]);
  }
  return names;
}

/** Unique `/skill:<name>` names referenced in `text` outside leading citations and code spans, in order of first appearance. */
export function scanSkillTokens(text: string): string[] {
  return [...new Set(findSkillTokens(text))];
}

/** Leading `<skill name="..." location="...">...</skill>` blocks emitted by Pi or `expandSkills`, plus the remaining body. */
export function parseSkillBlocks(text: string): ParsedSkillBlocks | null {
  const names: string[] = [];
  let at = 0;
  for (let match: RegExpExecArray | null; SKILL_BLOCK.lastIndex = at, (match = SKILL_BLOCK.exec(text)); at = SKILL_BLOCK.lastIndex) {
    names.push(match[1]);
  }
  if (!names.length) return null;
  return { names, body: text.slice(at) };
}

/** True when `text` is a single leading `/skill:<name>` whose token appears only once (so Pi's native expansion matches verbatim). */
function isNativeSingleLeading(text: string, name: string, count: number): boolean {
  if (count !== 1 || !text.startsWith(`/skill:${name}`)) return false;
  const after = text.slice(`/skill:${name}`.length);
  return after === '' || after.startsWith(' ');
}

/**
 * Expands mid-message and multi-skill `/skill:<name>` invocations into leading `<skill>` blocks matching Pi's own format.
 * Returns `undefined` when nothing needs rewriting (no known skills, or a single leading `/skill:<name>` left to Pi).
 */
export function expandSkills(text: string, commands: readonly SlashCommandInfo[], options?: { onError?: (path: string, error: unknown) => void; expandLeading?: boolean }): string | undefined {
  if (!text.includes('/skill:')) return undefined;
  const byName = new Map<string, SlashCommandInfo>();
  for (const cmd of commands) {
    if (cmd.source === 'skill' && cmd.name.startsWith(SKILL_PREFIX)) {
      const name = cmd.name.slice(SKILL_PREFIX.length);
      if (!byName.has(name)) byName.set(name, cmd);
    }
  }
  if (!byName.size) return undefined;

  const counts = new Map<string, number>();
  const known: string[] = [];
  for (const name of findSkillTokens(text)) {
    if (!byName.has(name)) continue;
    if (!counts.has(name)) known.push(name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (!known.length) return undefined;
  const singleLeading = known.length === 1 && isNativeSingleLeading(text, known[0], counts.get(known[0])!);
  if (singleLeading && !options?.expandLeading) return undefined;

  const blocks: string[] = [];
  for (const name of known) {
    const cmd = byName.get(name)!;
    const filePath = cmd.sourceInfo.path;
    const baseDir = cmd.sourceInfo.baseDir ?? dirname(filePath);
    try {
      const body = stripFrontmatter(readFileSync(filePath, 'utf-8')).trim();
      blocks.push(`<skill name="${name}" location="${filePath}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`);
    } catch (error) {
      options?.onError?.(filePath, error);
    }
  }
  if (!blocks.length) return undefined;
  if (singleLeading) {
    const args = text.slice(`/skill:${known[0]}`.length).trim();
    return args ? `${blocks[0]}\n\n${args}` : blocks[0];
  }
  return `${blocks.join('\n\n')}\n\n${text}`;
}
