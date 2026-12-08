/**
 * Small, dependency-free glob matcher tailored for ignore rules.
 *
 * Supported syntax:
 *  - `*` and `?` inside a path segment
 *  - `**` as a whole segment (zero or more directories)
 *  - `{a,b}` brace alternatives
 *  - `[abc]` / `[!abc]` character classes
 *  - `!pattern` negation (later rules win)
 *  - trailing `/` (directory only)
 *
 * A pattern without a slash matches a segment at any depth, like `.gitignore`
 * (e.g. `node_modules` ignores `a/b/node_modules/c.js`). Ignoring a path always
 * ignores everything below it.
 */

export interface CompiledRule {
  readonly raw: string;
  readonly negate: boolean;
  readonly dirOnly: boolean;
  readonly matchFile: RegExp;
  readonly matchDir: RegExp;
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

function escapeRegex(text: string): string {
  return text.replace(REGEX_SPECIAL, '\\$&');
}

function translateSegment(segment: string): string {
  let out = '';
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    switch (ch) {
      case '*':
        while (segment[i + 1] === '*') {
          i++;
        }
        out += '[^/]*';
        break;
      case '?':
        out += '[^/]';
        break;
      case '\\':
        if (i + 1 < segment.length) {
          out += escapeRegex(segment[++i]);
        } else {
          out += '\\\\';
        }
        break;
      case '[': {
        const end = segment.indexOf(']', i + 1);
        if (end === -1 || end === i + 1) {
          out += '\\[';
          break;
        }
        let body = segment.slice(i + 1, end);
        if (body.startsWith('!')) {
          body = `^${body.slice(1)}`;
        }
        out += `[${body.replace(/\\/g, '\\\\')}]`;
        i = end;
        break;
      }
      case '{': {
        const end = findMatchingBrace(segment, i + 1);
        if (end === -1) {
          out += '\\{';
          break;
        }
        const parts = splitTopLevel(segment.slice(i + 1, end));
        out += parts.length > 1
          ? `(?:${parts.map((part) => translateSegment(part)).join('|')})`
          : `\\{${translateSegment(parts[0] ?? '')}\\}`;
        i = end;
        break;
      }
      default:
        out += escapeRegex(ch);
    }
  }
  return out;
}

function findMatchingBrace(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      current += ch;
      if (i + 1 < text.length) {
        current += text[++i];
      }
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
    }
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function translatePathPattern(pattern: string): string {
  const segments = pattern.split('/');
  let out = '';
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const isLast = i === segments.length - 1;
    if (segment === '**') {
      if (isLast) {
        out += i === 0 ? '.*' : '(?:/.*)?';
      } else {
        out += '(?:[^/]+/)*';
      }
      continue;
    }
    out += translateSegment(segment);
    if (!isLast) {
      const nextIsTrailingDoubleStar = segments[i + 1] === '**' && i + 2 === segments.length;
      if (!nextIsTrailingDoubleStar) {
        out += '/';
      }
    }
  }
  return out;
}

export function compileGlob(rawPattern: string): CompiledRule | undefined {
  let pattern = rawPattern.trim();
  if (!pattern || pattern.startsWith('#')) {
    return undefined;
  }
  let negate = false;
  if (pattern.startsWith('!')) {
    negate = true;
    pattern = pattern.slice(1).trim();
    if (!pattern) {
      return undefined;
    }
  }

  pattern = pattern.replace(/\\/g, '/');
  while (pattern.startsWith('./')) {
    pattern = pattern.slice(2);
  }
  const dirOnly = pattern.length > 1 && pattern.endsWith('/');
  pattern = pattern.replace(/\/+$/, '').replace(/^\/+/, '');
  if (!pattern) {
    return undefined;
  }

  const hasSlash = pattern.includes('/');
  const body = hasSlash
    ? `^${translatePathPattern(pattern)}`
    : `(?:^|.*/)${translateSegment(pattern)}`;

  // Non-directory patterns match the path itself or anything below it.
  // Directory-only patterns match directories and their descendants, but not
  // a regular file that merely has the same name as the pattern.
  const descendants = '(?:/.*)?$';
  const requireDescendant = '/.*$';
  const matchDir = new RegExp(body + descendants);
  const matchFile = new RegExp(body + (dirOnly ? requireDescendant : descendants));

  return { raw: rawPattern, negate, dirOnly, matchFile, matchDir };
}

export class IgnoreMatcher {
  private readonly rules: CompiledRule[];

  constructor(patterns: readonly string[]) {
    this.rules = [];
    for (const pattern of patterns) {
      const rule = compileGlob(pattern);
      if (rule) {
        this.rules.push(rule);
      }
    }
  }

  /** Returns true when `relPath` (POSIX, workspace relative) should be skipped. */
  isIgnored(relPath: string, isDirectory: boolean): boolean {
    if (!relPath) {
      return false;
    }
    const normalized = relPath.replace(/^\.\//, '');
    let ignored = false;
    for (const rule of this.rules) {
      const regex = isDirectory ? rule.matchDir : rule.matchFile;
      if (regex.test(normalized)) {
        ignored = !rule.negate;
      }
    }
    return ignored;
  }

  get ruleCount(): number {
    return this.rules.length;
  }
}
