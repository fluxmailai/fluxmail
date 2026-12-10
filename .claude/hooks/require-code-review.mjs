#!/usr/bin/env node
// Claude Code PreToolUse hook for Bash. It blocks `gh pr create`, and
// `gh api repos/OWNER/REPO/pulls` when it creates one, in a
// repository that contains this script until the branch has been reviewed
// (by the code-reviewer agent, or /code-review and /security-review when the
// agent can't run, as REVIEW.md directs where the repo has one) and the review
// has been recorded with --mark.
//
// Hook:   node require-code-review.mjs            (reads hook JSON on stdin)
// Record: node require-code-review.mjs --mark [repo-path]
// Check:  node require-code-review.mjs --status [repo-path]
//
// A review is tied to a snapshot of the whole working tree (committed,
// uncommitted and untracked files that aren't ignored), so committing reviewed
// files keeps the review valid and any later edit needs a new one. Other git
// and gh commands pass through.

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const HOOK_RELATIVE_PATH = join('.claude', 'hooks', 'require-code-review.mjs');
const AGENT_RELATIVE_PATH = join('.claude', 'agents', 'code-reviewer.md');
const MARKER_NAME = 'claude-code-review-tree';
// gh accepts flags such as `-R owner/repo` between its words, and `new` is an
// alias of `pr create`. `gh stack submit` opens pull requests for a stack.
// A flag's value follows `=` or a space, or sits against a short flag, as in
// -Ro/r. Each flag reads one way only, so a long run of them stays quick.
const FLAGS = String.raw`(?:\s+-{1,2}[\w-]+(?:=\S*|[^\s\w=-]\S*|\s(?!-)\S+)?)*`;
const CREATE = String.raw`gh${FLAGS}\s+(?:pr${FLAGS}\s+(?:create|new)|stack${FLAGS}\s+submit)\b`;
const PR_CREATE = new RegExp(String.raw`\b${CREATE}`);
// The same call as the words of one command, starting at its gh word.
const CREATE_WORDS = new RegExp(`^${CREATE}`);
// Cloud sessions can't reach GitHub's GraphQL API, which `gh pr create` uses,
// so they open pull requests over REST with `gh api repos/OWNER/REPO/pulls`.
// A command that may do that gets the same check as `gh pr create`. Each
// `gh api` call is read word by word, including inside `$(...)`, backticks,
// `bash -c` and wrappers such as sudo or xargs, so text in a PR body or a
// commit message neither hides a call nor counts as one. A call whose path or
// query the hook can't read counts as opening a pull request in the current
// repository. The aim is to catch the ways an agent opens one, not to parse
// every shell command.
const HEREDOC_OPEN = /^<<-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/;
const GH_API = new RegExp(String.raw`\bgh${FLAGS}\s+api\b`, 'g');
const MENTIONS_GH_API = /\bgh\b[\s\S]*\bapi\b/;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'eval']);
const WRAPPERS = new Set([
  'sudo',
  'env',
  'command',
  'exec',
  'time',
  'nohup',
  'xargs',
  'timeout',
  'nice',
  'ionice',
  'stdbuf',
  'caffeinate',
  'setsid',
  'doas',
  'unbuffer',
]);
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'coproc']);
const GH_VALUE_FLAGS = new Set(['-R', '--repo']);
const API_SHORT_VALUE = new Set(['f', 'F', 'X', 'H', 'p', 'q', 't']);
const API_LONG_VALUE = new Set([
  'field',
  'raw-field',
  'method',
  'header',
  'input',
  'jq',
  'template',
  'hostname',
  'cache',
  'preview',
]);
const isGh = (word) => /(^|\/)gh$/.test(word);
const baseName = (word) => word.split('/').at(-1);
// Commands whose NAME=value words set a variable.
const DECLARES = new Set(['export', 'declare', 'typeset', 'readonly', 'local', 'env']);
// `+=` appends to a value the hook can't see, so it keeps the operator and
// names no repository or host.
const GH_VARIABLE = /^(GH_REPO|GH_HOST)(?:=|(?=\+=))([\s\S]*)$/;
// A redirection, which `<(...)` is not, and one whose target is the next
// word.
const REDIRECTION = /^\d*(?:[<>](?!\()|&>)/;
const BARE_REDIRECTION = /^\d*(?:[<>]+|&>>?|>&)$/;

// `raw` without heredocs and comments, or null when a heredoc that may hold
// a gh command never closes. The rest of the line that opens a heredoc stays,
// so a command after `<<EOF` on that line is still read. Only a `<<` the
// shell reads as a heredoc counts: not one in quotes, a comment, `$((...))`,
// a here-string or an earlier heredoc's body. With `blank`, quoted text goes
// too: '...' becomes '' and "..." becomes "". A backslash at the end of a
// line goes as well, so `gh pr \` then `create` reads as one command.
function withoutHeredocs(raw, blank = false) {
  let out = '';
  // What closes each open double-quoted string, substitution or subshell.
  const open = [];
  let pending = [];
  const emit = (text) => {
    if (!blank || !open.includes('"')) out += text;
  };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\' && raw[i + 1] === '\n') {
      // The shell drops a backslash at the end of a line, even inside a word.
      i++;
    } else if (c === '\\' && i + 1 < raw.length) {
      emit(c + raw[++i]);
    } else if (raw.startsWith('$((', i)) {
      const close = raw.indexOf('))', i);
      const stop = close === -1 ? raw.length : close + 2;
      emit(raw.slice(i, stop));
      i = stop - 1;
    } else if (raw.startsWith('$(', i)) {
      emit('$(');
      open.push(')');
      i++;
    } else if (c === '`') {
      if (open.at(-1) === '`') open.pop();
      else open.push('`');
      emit(c);
    } else if (open.at(-1) === '"') {
      if (c === '"') open.pop();
      emit(c);
    } else if (c === '"') {
      emit(c);
      open.push('"');
    } else if (c === "'") {
      const close = raw.indexOf("'", i + 1);
      const stop = close === -1 ? raw.length : close + 1;
      emit(blank ? "''" : raw.slice(i, stop));
      i = stop - 1;
    } else if (c === '#' && (i === 0 || /[\s;&|()]/.test(raw[i - 1]))) {
      const eol = raw.indexOf('\n', i);
      i = (eol === -1 ? raw.length : eol) - 1;
    } else if (c === '(') {
      emit(c);
      open.push(')');
    } else if (c === ')') {
      if (open.at(-1) === ')') open.pop();
      emit(c);
    } else if (c === '<' && raw[i + 1] === '<' && raw[i - 1] !== '<') {
      const opener = raw.slice(i).match(HEREDOC_OPEN);
      if (opener) {
        pending.push(opener[1] ?? opener[2] ?? opener[3]);
        emit(' ');
        i += opener[0].length - 1;
      } else {
        emit(c);
      }
    } else if (c === '\n' && pending.length) {
      // Each body runs to a line that holds only its delimiter. A `)` after
      // the delimiter, as in `EOF)`, closes it too: the shell warns and goes
      // on.
      let at = i;
      for (const delimiter of pending) {
        let closed = false;
        while (!closed && at < raw.length) {
          const eol = raw.indexOf('\n', at + 1);
          const lineEnd = eol === -1 ? raw.length : eol;
          const line = raw.slice(at + 1, lineEnd);
          const rest = line.trimStart().slice(delimiter.length);
          closed = line.trimStart().startsWith(delimiter) && /^\s*(?:\)|$)/.test(rest);
          at = closed && rest.trim() ? at + 1 + line.indexOf(delimiter) + delimiter.length : lineEnd;
        }
        if (!closed && /\bgh\b/.test(raw.slice(i))) return null;
      }
      pending = [];
      i = at - 1;
    } else {
      emit(c);
    }
  }
  return out;
}

// The end of the `$(...)` that starts at `text[i]`: the index of its `)`.
function substitutionEnd(text, i) {
  let depth = 0;
  let j = i + 1;
  for (; j < text.length; j++) {
    if (text[j] === '(') depth++;
    else if (text[j] === ')' && --depth === 0) break;
  }
  return j;
}

// The simple commands in `text`, each as its words with quotes removed, and
// in `subs` the text of each `$(...)` and backtick substitution the shell
// runs, which leaves out those inside single quotes. Comments end at the
// line's end. `$(...)` stays inside its word, and the operators of
// redirections such as `2>&1` stay in theirs.
function commandsOf(text) {
  const commands = [];
  let words = [];
  let subs = [];
  let word = '';
  let started = false;
  // Adds the substitution at `text[i]` to the word and returns where it ends.
  const substitution = (i) => {
    const tick = text[i] === '`';
    const found = tick ? text.indexOf('`', i + 1) : substitutionEnd(text, i);
    const end = found === -1 ? text.length : found;
    subs.push(text.slice(i + (tick ? 1 : 2), end));
    word += text.slice(i, end + 1);
    started = true;
    return end;
  };
  const endWord = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(Object.assign(words, { subs }));
    words = [];
    subs = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '#' && !started) {
      const eol = text.indexOf('\n', i);
      i = eol === -1 ? text.length : eol - 1;
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1);
      const stop = close === -1 ? text.length : close;
      word += text.slice(i + 1, stop);
      started = true;
      i = stop;
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '`' || text.startsWith('$(', j)) {
          j = substitution(j) + 1;
          continue;
        }
        if (text[j] === '\\' && j + 1 < text.length) j++;
        word += text[j];
        j++;
      }
      started = true;
      i = j;
    } else if (c === '\\' && i + 1 < text.length) {
      // A backslash before a newline joins two lines and starts no word.
      if (text[i + 1] !== '\n') {
        word += text[i + 1];
        started = true;
      }
      i++;
    } else if (c === '`' || (/[$<>]/.test(c) && text[i + 1] === '(')) {
      // `$(...)`, backticks, and process substitution: `<(...)`, `>(...)`.
      i = substitution(i);
    } else if ((c === '&' && (text[i - 1] === '>' || text[i + 1] === '>')) || (c === '>' && text[i + 1] === '&')) {
      word += c;
      started = true;
    } else if (c === '|' && text[i + 1] === '&') {
      endCommand();
      i++;
    } else if (/[;&|\n()]/.test(c)) {
      endCommand();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word += c;
      started = true;
    }
  }
  endCommand();
  return commands;
}

// The `gh api` call that starts at `words[0]`.
function apiCall(words) {
  let i = 1;
  while (words[i]?.startsWith('-')) i += GH_VALUE_FLAGS.has(words[i]) ? 2 : 1;
  if (words[i] !== 'api') return undefined;
  const call = {
    path: undefined,
    method: undefined,
    fields: [],
    input: false,
    hostname: undefined,
  };
  const take = (flag, value) => {
    if (flag === 'X' || flag === 'method') call.method = value;
    else if (['f', 'F', 'field', 'raw-field'].includes(flag)) call.fields.push(value ?? '');
    else if (flag === 'input') call.input = true;
    else if (flag === 'hostname') call.hostname = value;
  };
  for (let j = i + 1; j < words.length; j++) {
    const arg = words[j];
    const long = arg.match(/^--([\w-]+)(?:=([\s\S]*))?$/);
    if (arg === '--') {
      call.path ??= words[j + 1];
      break;
    } else if (REDIRECTION.test(arg)) {
      // A bare operator takes the next word as its target.
      if (BARE_REDIRECTION.test(arg)) j++;
    } else if (long) {
      const [, name, attached] = long;
      if (API_LONG_VALUE.has(name)) take(name, attached ?? words[++j]);
    } else if (/^-[A-Za-z]/.test(arg)) {
      // gh reads -if x as -i -f x, so any letter may start a value. It also
      // reads -X=POST as -X POST.
      for (let k = 1; k < arg.length; k++) {
        if (!API_SHORT_VALUE.has(arg[k])) continue;
        const attached = arg.slice(k + 1).replace(/^=(?=.)/, '');
        take(arg[k], attached || words[++j]);
        break;
      }
    } else if (call.path === undefined) {
      call.path = arg;
    }
  }
  return call;
}

// The script the shell at `words[at]` runs: the word after its options when
// they include -c, alone or combined as in -lc, or the rest of an eval. It is
// undefined when the shell runs a file, which the hook doesn't read, and null
// when the script comes from stdin, as in `bash <<EOF` or `echo ... | sh`. A
// here-string, as in `bash <<< "gh pr create"`, is the script itself.
function shellScript(words, at) {
  if (words[at].split('/').at(-1) === 'eval') return words.slice(at + 1).join(' ');
  let reads = false;
  let stdin = false;
  let i = at + 1;
  for (; /^[-+]/.test(words[i] ?? ''); i++) {
    if (/^-[A-Za-z]*c/.test(words[i])) reads = true;
    else if (words[i] === '-' || /^-[A-Za-z]*s/.test(words[i])) stdin = true;
    else if (/^(?:[-+][oO]|--rcfile|--init-file)$/.test(words[i])) i++;
  }
  if (reads) return words[i];
  if (words[i]?.startsWith('<<<')) return words[i].slice(3) || words[i + 1] || '';
  return stdin || words[i] === undefined ? null : undefined;
}

// The value of each -R or --repo among a gh call's words. A flag such as
// --title takes the next word, or the rest of its own word in -tRelease, as
// its value, whatever that looks like.
const CREATE_SHORT_VALUE = 'abBFHlmprTt';
const CREATE_LONG_VALUE =
  /^--(?:assignee|base|body|body-file|head|label|milestone|project|recover|reviewer|template|title)$/;
function repoFlags(args) {
  const repos = [];
  for (let k = 0; k < args.length; k++) {
    const long = args[k].match(/^--repo(?:=([\s\S]*))?$/);
    if (long) repos.push(long[1] ?? args[++k] ?? '');
    else if (CREATE_LONG_VALUE.test(args[k])) k++;
    else if (/^-[A-Za-z]/.test(args[k])) {
      // gh reads -dR o/r as -d -R o/r, so any letter may start a value.
      const letters = args[k].slice(1);
      const at = [...letters].findIndex((letter) => letter === 'R' || CREATE_SHORT_VALUE.includes(letter));
      if (at === -1) continue;
      const attached = letters.slice(at + 1).replace(/^=(?=.)/, '');
      const value = attached || args[++k] || '';
      if (letters[at] === 'R') repos.push(value);
    }
    // A variable, substitution or brace expansion in a flag's place, or in
    // a flag's name, may add -R itself.
    else if (/^[^=]*[$`]|^\{/.test(args[k])) repos.push(args[k]);
  }
  return repos;
}

// What a walk over a command collects besides its `gh api` calls.
const newContext = () => ({
  // The text of each substitution and nested shell script.
  inners: [],
  // Each `gh pr create` or `gh stack submit`.
  creates: [],
  // GH_REPO and GH_HOST values set anywhere in the command line, outside a
  // gh call's own command.
  assigned: { GH_REPO: [], GH_HOST: [] },
  // Whether a wrapper such as `env -C` runs a nested script elsewhere.
  moved: false,
});

// Every `gh api` call that `text` runs, or null when the hook can't follow
// them: they nest too deeply, a heredoc never closes, or a shell reads its
// script from stdin. Each call, and each `gh pr create` in `context`, carries
// the GH_REPO and GH_HOST its own command sets and whether a wrapper runs it
// in another directory.
function ghApiCalls(text, depth = 0, context = newContext()) {
  const plain = depth > 4 ? null : withoutHeredocs(text);
  if (plain === null) return null;
  const calls = [];
  const nested = (inner) => {
    context.inners.push(inner);
    const found = ghApiCalls(inner, depth + 1, context);
    if (!found) return false;
    calls.push(...found);
    return true;
  };
  for (const words of commandsOf(plain)) {
    for (const inner of words.subs) if (!nested(inner)) return null;
    // The command comes after assignments and words such as `then` or `{`
    // that start a compound command, and after the name in `function f {`.
    let i = 0;
    for (;;) {
      if (words[i] === 'function') i += 2;
      else if (words[i] === 'coproc' && words[i + 2] === '{') i += 2;
      else if (KEYWORDS.has(words[i]) || /^[A-Za-z_]\w*\+?=/.test(words[i] ?? '')) i++;
      else break;
    }
    // A GH_REPO or GH_HOST set in a command that runs no gh itself may reach
    // a later one: set alone or with `export`, or as a prefix of a function
    // or script that runs gh. Other words, such as text to print, set
    // nothing.
    if (!words.some(isGh)) {
      let command = i;
      while (words[command] === 'command' || words[command] === 'builtin') command++;
      const sets = DECLARES.has(baseName(words[command] ?? '')) ? words : words.slice(0, i);
      for (const word of sets) {
        const [, name, value] = word.match(GH_VARIABLE) ?? [];
        if (name) context.assigned[name].push(value);
      }
    }
    if (i >= words.length) continue;
    // How the gh word at `at` runs: the variables its own command sets, as a
    // prefix or through env, and whether `env -C` or `sudo -D` moves it.
    const setting = (at) => {
      const before = words.slice(0, at);
      const env = {};
      for (const word of before) {
        const [, name, value] = word.match(GH_VARIABLE) ?? [];
        if (name) env[name] = value;
      }
      const moves = (wrapper, option) => {
        const from = before.findIndex((word) => baseName(word) === wrapper);
        return from !== -1 && before.slice(from + 1).some((w) => option.test(w));
      };
      return {
        env,
        moved:
          moves('env', /^(?:-[A-Za-z0-9]*C|--chdir(?:=|$))/) || moves('sudo', /^(?:-[A-Za-z0-9]*D|--chdir(?:=|$))/),
      };
    };
    for (let at = 0; at < words.length; at++) {
      if (!isGh(words[at])) continue;
      // The shell takes redirections out before gh sees its words.
      const args = [];
      for (let k = at + 1; k < words.length; k++) {
        if (!REDIRECTION.test(words[k])) args.push(words[k]);
        else if (BARE_REDIRECTION.test(words[k])) k++;
      }
      // Anything but plain flag and path characters reads as `_`, so a
      // quoted value stays one word.
      const shape = args.map((arg) => arg.replace(/[^\w./:=@,+-]/g, '_') || '_');
      if (CREATE_WORDS.test(['gh', ...shape].join(' '))) {
        const repos = repoFlags(args);
        // xargs adds flags the hook can't see.
        if (words.slice(0, at).some((word) => baseName(word) === 'xargs')) repos.push('');
        context.creates.push({ repos, ...setting(at) });
      }
    }
    // A script that the word at `at` runs gets what its command sets, even
    // when a later word, such as the script's own name, reads `gh`.
    const inherit = (at) => {
      const outer = setting(at);
      for (const [name, value] of Object.entries(outer.env)) context.assigned[name].push(value);
      if (outer.moved) context.moved = true;
    };
    // Reads the gh call or shell script at `words[at]`.
    const read = (at) => {
      if (isGh(words[at])) {
        const call = apiCall(words.slice(at));
        if (call) calls.push(Object.assign(call, setting(at)));
      } else if (SHELLS.has(baseName(words[at]))) {
        inherit(at);
        const script = shellScript(words, at);
        if (script === null || (script && !nested(script))) return false;
      }
      return true;
    };
    if (WRAPPERS.has(baseName(words[i]))) {
      // A wrapper's own options come first, as in sudo -u gh gh api ..., so
      // any later gh or shell word may be the command it runs. `env -S` runs
      // its string, with the words after it, as a command.
      let own = false;
      for (let at = i; at < words.length; at++) {
        if (baseName(words[at]) === 'env') own = true;
        else if (isGh(words[at]) || SHELLS.has(baseName(words[at]))) own = false;
        const split = own && at > i && words[at].match(/^(?:-[A-Za-z0-9]*S|--split-string)=?([\s\S]*)$/);
        if (split) {
          const rest = words.slice(at + (split[1] ? 1 : 2));
          inherit(at);
          if (!nested([split[1] || words[at + 1] || '', ...rest].join(' '))) return null;
        }
        if (at > i && !read(at)) return null;
      }
    } else if (!read(i)) {
      return null;
    }
  }
  return calls;
}

// Whether a GraphQL document takes an operation or field name from the shell,
// as in "mutation { $OP(input: ...) }", so the hook can't tell what it runs.
// GraphQL's own variables and argument values sit inside parentheses, and
// quoted values inside strings, so only a `$` or backtick outside both
// counts. One inside the braces of a document that is plainly a query is
// read as a field of that query. A value that closes the braces and starts
// a mutation is not caught.
function namesFieldFromShell(query) {
  const code = query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n]*/g, '');
  const reads = /^\s*(?:query\b|\{)/.test(code) && !/\bmutation\b/i.test(code);
  let parens = 0;
  let braces = 0;
  for (const c of code) {
    if (c === '(') parens++;
    else if (c === ')') parens--;
    else if (c === '{') braces++;
    else if (c === '}') braces--;
    else if ((c === '$' || c === '`') && parens <= 0 && !(reads && braces > 0)) return true;
  }
  return false;
}

// The repository a call opens a pull request in, such as o/r, undefined when
// it doesn't open one, `.` for gh's placeholder for the current repository,
// `?` when the hook can't read it, or host:o/r on another host.
function apiPullRequest(call) {
  const url = (call.path ?? '').match(/^https?:\/\/([^/]+)/);
  const host = (call.hostname ?? url?.[1] ?? 'github.com').toLowerCase().replace(/^api\./, '');
  const path = (call.path ?? '')
    .replace(/^https?:\/\/[^/]+(?:\/api\/v3)?/, '')
    .replace(/^\/+/, '')
    .replace(/[?#][\s\S]*$/, '');
  if (path === 'graphql') {
    // Only the query says what the call does. Other fields are its
    // variables, such as a thread id read from a shell variable, unless the
    // hook can't read a field's name.
    const unread =
      call.input ||
      call.fields.some(
        (f) =>
          /^query=(?:@|\$)/.test(f) ||
          /^[^=]*[$`]/.test(f) ||
          (f.startsWith('query=') && namesFieldFromShell(f.slice(6))),
      );
    if (unread || call.fields.some((f) => /createPullRequest/i.test(f))) return '?';
    return undefined;
  }
  const method = (call.method ?? (call.fields.length || call.input ? 'POST' : 'GET')).toUpperCase();
  // A method from a variable or a command's output may be POST.
  if (method !== 'POST' && !/[$`]/.test(method)) return undefined;
  // A path built from a variable counts when the hook can't tell it isn't a
  // pull request: a command's output, or a variable in its last part or
  // before a last part of pulls.
  if (!path) return '?';
  if (/\$\(|`/.test(path) || (path.includes('$') && /(?:^|\/)(?:pulls|[^/]*\$[^/]*)\/?$/.test(path))) return '?';
  const target = path.match(/^repos\/(\S+)\/pulls\/?$/)?.[1];
  if (!target) return undefined;
  const named = /^[\w.-]+\/[\w.-]+$/.test(target) ? target : undefined;
  if (host !== 'github.com') return `${host}:${named ?? target}`;
  if (target === '{owner}/{repo}' || target === ':owner/:repo') return '.';
  return named ?? '?';
}

// Whether the command may open a pull request over the API: undefined when it
// can't, or the repositories it names, whether it targets the current one,
// and the calls that do. `bare` is the command without quote characters and
// `calls` what ghApiCalls read from it.
function apiPullRequests(bare, calls) {
  if (!MENTIONS_GH_API.test(bare)) return undefined;
  if (!calls) return { repos: [], current: true, calls: [] };
  const opens = calls
    .map((call) => ({ ...call, target: apiPullRequest(call) }))
    .filter((call) => call.target !== undefined);
  if (!opens.length) return undefined;
  const targets = opens.map((call) => call.target);
  return {
    repos: targets.filter((t) => t !== '.' && t !== '?'),
    current: targets.some((t) => t === '.' || t === '?'),
    calls: opens,
  };
}

// The github.com repositories the checkout's remotes name, such as
// fluxmailai/fluxmail-web. A remote on another host says nothing about a
// repository of the same name on github.com. A host with no dot, as in
// git@work:owner/repo.git, is an SSH alias that may stand for github.com.
const GITHUB_REMOTE = /(?:[@/.]github\.com(?::\d+)?[:/]|\s(?:[\w.-]+@)?[\w-]+:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?\s/i;
function remoteRepos(top) {
  try {
    return git(top, ['remote', '-v'])
      .split('\n')
      .map((line) => line.match(GITHUB_REMOTE)?.[1])
      .filter(Boolean)
      .map((repo) => repo.toLowerCase());
  } catch {
    return [];
  }
}

// The github.com repository a -R, --repo or GH_REPO value names, such as o/r,
// or undefined when it names another host or the hook can't read it.
function namedRepo(value) {
  const repo = value
    .replace(/^(?:git@github\.com:|(?:https?:\/\/)?(?:github\.com\/)?)/i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo.toLowerCase() : undefined;
}

// GH_REPO, GH_HOST, or a gh word followed by -R, --repo or a variable in a
// flag's place, anywhere in a command the hook couldn't read word by word.
const UNREAD_TARGET = /\bGH_(?:REPO|HOST)\+?=|\bgh\b[^;&|\n]*\s(?:-[A-Za-z]*R|--repo(?![\w-])|[$`])/;
const DIR_CHANGE = /(?:^|[\s;&|(])(?:cd|pushd|popd)\b/;
// A leading `cd <dir> &&` (or `;`) moves where `gh` runs. Anything subtler
// than one literal path is rejected instead of guessed at.
const LEADING_CD = /^\s*cd\s+("[^"$`]*"|'[^']*'|[^\s;&|$`"']+)\s*(?:&&|;)/;

// The command with quoted text, comments and heredoc bodies blanked out, so a
// commit message or `echo` that mentions `gh pr create` isn't mistaken for
// one, and an apostrophe in one doesn't hide a command after it.
function unquoted(command) {
  return (
    withoutHeredocs(command, true) ??
    command
      .replace(/'[^']*'/g, "''")
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/\\\n/g, '')
  );
}

function git(cwd, args, extraEnv) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function repoTop(dir) {
  try {
    return git(dir, ['rev-parse', '--show-toplevel']);
  } catch {
    return null;
  }
}

function gitPath(top, name) {
  return resolve(top, git(top, ['rev-parse', '--git-path', name]));
}

// The tree of the whole working tree, built in a throwaway copy of the index
// so the real index and staging area are never touched.
function workingTree(top) {
  const tmp = mkdtempSync(join(tmpdir(), 'claude-review-'));
  const index = join(tmp, 'index');
  try {
    const indexPath = gitPath(top, 'index');
    if (existsSync(indexPath)) {
      copyFileSync(indexPath, index);
      // Git trusts cached file stats only for entries older than the index
      // file, so keep the original time, rounded down so the copy is never
      // newer, or edits made in the same second as the last index write
      // would be missed.
      const { atimeMs, mtimeMs } = statSync(indexPath);
      utimesSync(index, atimeMs / 1000, Math.floor(mtimeMs - 1) / 1000);
    }
    const env = { GIT_INDEX_FILE: index };
    git(top, ['add', '--all', '--', '.'], env);
    return git(top, ['write-tree'], env);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function readMarker(top) {
  try {
    return readFileSync(gitPath(top, MARKER_NAME), 'utf8').trim();
  } catch {
    return null;
  }
}

// A branch that deletes REVIEW.md still owes the review its base asks for.
function hasReviewGuide(top) {
  if (existsSync(join(top, 'REVIEW.md'))) return true;
  for (const base of ['origin/HEAD', 'origin/main']) {
    try {
      git(top, ['cat-file', '-e', `${base}:REVIEW.md`]);
      return true;
    } catch {
      // Try the next base, then fall back to a plain review.
    }
  }
  return false;
}

function blockReason(top) {
  const mark = `node ${JSON.stringify(join(top, HOOK_RELATIVE_PATH))} --mark ${JSON.stringify(top)}`;
  const agent = join(top, AGENT_RELATIVE_PATH);
  const scope = `everything the pull request will contain (the branch's changes against its base, plus uncommitted and untracked files in ${JSON.stringify(top)})`;
  const modelNote = "If the review didn't run on Opus at high, tell the user which model and effort ran it.";
  const skill = hasReviewGuide(top)
    ? `/code-review high on ${scope}, told to read REVIEW.md first, plus /security-review when REVIEW.md calls for one. When the base's REVIEW.md differs from the branch's, or the branch deletes it, read the base's version with git show and follow the stricter rules. ${modelNote}`
    : `/code-review high on ${scope}.`;
  const review = existsSync(agent)
    ? `1. Start the code-reviewer agent (${JSON.stringify(agent)}) with model "opus" and effort "high" on the Agent call, because desktop sessions can ignore the agent file's own settings. Have it review the branch, naming ${JSON.stringify(top)} as the repository and the pull request's base branch. If you can't start the agent, or it says no review happened, run /code-review high on ${scope} yourself, following code-reviewer.md's steps for REVIEW.md and the security review (its read-only rules and its reply rules are for the agent only). ${modelNote} If no review can run, tell the user instead of recording one.`
    : `1. Run ${skill}`;
  return [
    `Pull request blocked: the branch in ${top} hasn't been reviewed.`,
    '',
    'Before opening the pull request:',
    review,
    '2. Fix every issue it flags. If you leave one unfixed on purpose, tell the user which one and why.',
    '3. Run the checks the change needs again.',
    `4. Record the review: ${mark}`,
    '5. Retry creating the pull request.',
    '',
    'Recording a review ties it to the current files. Any later edit needs another review before the pull request is opened.',
  ].join('\n');
}

function checkRepo(top) {
  if (!existsSync(join(top, HOOK_RELATIVE_PATH))) return { ok: true };
  if (readMarker(top) === workingTree(top)) return { ok: true };
  return { ok: false, reason: blockReason(top) };
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }),
  );
}

// `command` is the unquoted text; `raw` keeps the quoted `cd` path.
function targetDir(command, raw, cwd, at) {
  const before = command.slice(0, at);
  const cd = raw.match(LEADING_CD);
  if (!cd) return DIR_CHANGE.test(before) ? null : cwd;
  if (DIR_CHANGE.test(before.slice(command.match(LEADING_CD)?.[0].length ?? 0))) return null;
  const dir = cd[1].replace(/^(["'])(.*)\1$/, '$2');
  if (dir === '-' || dir.startsWith('~')) return null;
  return resolve(cwd, dir);
}

function runHook() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch (error) {
    console.error(`require-code-review: couldn't parse hook input: ${error.message}`);
    return;
  }
  const command = input?.tool_input?.command;
  if (typeof command !== 'string') return;
  const plain = unquoted(command);
  const cli = plain.search(PR_CREATE);
  const bare = command.replace(/['"\\]/g, '');
  // Substitutions and `bash -c` scripts, which quotes hide from `plain`.
  const context = newContext();
  // The shell joins a line that ends in a backslash to the next one, even in
  // the middle of a word.
  const joined = command.replace(/\\\n/g, '');
  const followed = /\bgh\b/.test(joined) || MENTIONS_GH_API.test(bare) ? ghApiCalls(command, 0, context) : [];
  const { inners, creates } = context;
  const nestedCli = followed
    ? inners.some((inner) => PR_CREATE.test(unquoted(inner)))
    : /\bgh\b[\s\S]*\b(?:pr|stack)\b/.test(command);
  const api = apiPullRequests(bare, followed);
  // The word-by-word read also finds a call with a quoted word, as in
  // `"gh" pr create`.
  const creating = cli !== -1 || nestedCli || creates.length > 0;
  if (!creating && !api) return;
  // A `cd` before the last `gh api` call moves where it runs, and so does
  // one inside a substitution or script that runs gh, or a wrapper such as
  // `env -C`.
  const opens = [...creates, ...(api?.calls ?? [])];
  const movedInside =
    context.moved ||
    opens.some((call) => call.moved) ||
    inners.some((inner) => /\bgh\b/.test(inner) && DIR_CHANGE.test(unquoted(inner)));
  const lastApi = [...plain.matchAll(GH_API)].at(-1)?.index ?? plain.length;
  const at = cli === -1 || api ? Math.max(cli, lastApi) : cli;
  const dir = movedInside ? null : targetDir(plain, command, input.cwd || process.cwd(), at);
  const top = dir && existsSync(dir) ? repoTop(dir) : null;
  if (!top) {
    deny(
      'Pull request blocked: the review gate could not tell which repository this pull request comes from. Run `gh pr create` or `gh api repos/OWNER/REPO/pulls` from inside the repository, on its own or after one `cd` with a literal path.',
    );
    return;
  }
  try {
    // GH_HOST moves a call to another host. -R, --repo and GH_REPO send
    // `gh pr create`, or a REST call to gh's placeholder for the current
    // repository, to one the checkout's review covers only if its remotes
    // name it. A call's own command sets these last; otherwise an assignment
    // anywhere in the command or the environment does.
    const ambient = (name) => [...context.assigned[name], process.env[name]].filter(Boolean);
    const set = (call, name) => (call.env[name] === undefined ? ambient(name) : [call.env[name]].filter(Boolean));
    // Every call that may open a pull request was read word by word.
    const read = followed && (!creating || creates.length > 0) && (!api || api.calls.length > 0);
    if (!read && UNREAD_TARGET.test(joined)) {
      deny(
        'Pull request blocked: the review gate could not read where -R, --repo, GH_REPO or GH_HOST sends this pull request. Run `gh pr create` on its own and write the repository as OWNER/REPO.',
      );
      return;
    }
    const hosts = read ? opens.flatMap((call) => set(call, 'GH_HOST')) : ambient('GH_HOST');
    if (hosts.some((host) => host !== 'github.com')) {
      deny(
        'Pull request blocked: GH_HOST points gh at another host, so the review gate could not tell where this pull request goes. Leave GH_HOST unset.',
      );
      return;
    }
    const remotes = remoteRepos(top);
    const outside = (repo) =>
      `Pull request blocked: this command opens a pull request in ${repo}, but it runs in ${top}, whose remotes don't include it. Run it from inside a clone of ${repo}.`;
    const elsewhere = api?.repos.find((repo) => !remotes.includes(repo.toLowerCase()));
    if (elsewhere) {
      deny(outside(elsewhere));
      return;
    }
    const named = read
      ? [
          // gh reads GH_REPO only when the call has no -R or --repo.
          ...creates.flatMap((call) => (call.repos.length ? call.repos : set(call, 'GH_REPO'))),
          ...(api?.calls ?? [])
            .filter((call) => call.target === '.' || call.target === '?')
            .flatMap((call) => set(call, 'GH_REPO')),
        ]
      : ambient('GH_REPO');
    const other = named.find((repo) => !remotes.includes(namedRepo(repo)));
    if (other !== undefined) {
      deny(
        namedRepo(other)
          ? outside(namedRepo(other))
          : 'Pull request blocked: the review gate could not read which repository -R, --repo or GH_REPO names, or which flags a variable or xargs adds. Write the flags out, with the repository as OWNER/REPO.',
      );
      return;
    }
    const result = checkRepo(top);
    if (!result.ok) deny(result.reason);
  } catch (error) {
    console.error(`require-code-review: check failed in ${top}: ${error.message}`);
    deny(
      `Pull request blocked: the review gate failed in ${top}: ${error.message}. Fix the cause, or ask the user how to proceed.`,
    );
  }
}

function repoFromArgs(arg) {
  const dir = resolve(arg ?? process.cwd());
  const top = repoTop(dir);
  if (!top) {
    console.error(`Not a git repository: ${dir}`);
    process.exit(1);
  }
  return top;
}

const [mode, arg] = process.argv.slice(2);
if (mode === '--mark') {
  const top = repoFromArgs(arg);
  const tree = workingTree(top);
  writeFileSync(gitPath(top, MARKER_NAME), `${tree}\n`);
  console.log(`Recorded the code review for ${top} (tree ${tree}).`);
} else if (mode === '--status') {
  const top = repoFromArgs(arg);
  const result = checkRepo(top);
  console.log(result.ok ? `Pull requests allowed in ${top}.` : result.reason);
  process.exit(result.ok ? 0 : 1);
} else if (mode === undefined) {
  runHook();
} else {
  console.error(`Unknown option: ${mode}. Use --mark or --status, or no option to run as a hook.`);
  process.exit(2);
}
