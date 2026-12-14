'use strict';
// Shared helpers for hadome. Node standard library only. Nothing here touches the network.

const fs = require('fs');
const path = require('path');

const DATA_DIR_NAME = '.hadome';

// Read all of stdin as JSON. Returns null when the input is empty or not JSON.
function readStdinJson() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    return null;
  }
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// The project folder the session started in. Claude Code exports CLAUDE_PROJECT_DIR to hook processes.
function projectDir(input) {
  return process.env.CLAUDE_PROJECT_DIR || (input && input.cwd) || process.cwd();
}

// Create <project>/.hadome/ with its own .gitignore ("*"), so the log is never committed by accident.
function dataDir(project) {
  const dir = path.join(project, DATA_DIR_NAME);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const gi = path.join(dir, '.gitignore');
  if (!fs.existsSync(gi)) {
    fs.writeFileSync(gi, '# hadome: local work log. Kept out of git on purpose.\n*\n');
  }
  return dir;
}

function safeId(id) {
  return String(id || 'unknown').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80) || 'unknown';
}

function sessionEventsFile(project, sessionId) {
  const dir = path.join(dataDir(project), 'sessions');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, safeId(sessionId) + '.jsonl');
}

// Append one small JSON line. Appends are used (not rewrite) so tool calls that run in parallel do not lose events.
function appendEvent(project, sessionId, event) {
  const file = sessionEventsFile(project, sessionId);
  fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...event }) + '\n');
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip a broken line instead of failing the whole log
    }
  }
  return out;
}

// Write a file through a temp file + rename so a reader never sees half a file.
function writeAtomic(file, text) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// ---- shell command splitting (good enough for a guard; not a full shell parser) ----

// Split a command line into tokens, honoring single/double quotes. Separators become their own tokens.
function tokenize(cmd) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasCur = false;
  const push = () => {
    if (hasCur) tokens.push(cur);
    cur = '';
    hasCur = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      hasCur = true;
      continue;
    }
    if (c === ' ' || c === '\t') {
      push();
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '$(') {
      push();
      tokens.push({ sep: two });
      i++;
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r' || c === '(' || c === ')' || c === '`' || c === '{' || c === '}') {
      push();
      tokens.push({ sep: c });
      continue;
    }
    cur += c;
    hasCur = true;
  }
  push();
  return tokens;
}

// Words that only wrap the real command written after them ("sudo -u root rm -rf x", "timeout 10 rm -rf x").
// v = options that take a separate value ("-u root"), pos = plain words before the command ("10" for timeout),
// str = options whose value is itself a command string ("env -S '...'", "flock f -c '...'").
const WRAPPERS = {
  sudo: { v: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-T', '-U', '-R', '--user', '--group', '--host', '--prompt', '--close-from', '--chdir', '--role', '--type', '--command-timeout', '--other-user', '--chroot'] },
  doas: { v: ['-u', '-a', '-C'] },
  su: { v: ['-s', '--shell', '-g', '--group', '-G', '--supp-group'], pos: 1, str: ['-c', '--command'] },
  runuser: { v: ['-s', '--shell', '-g', '--group', '-G', '--supp-group', '-u', '--user'], pos: 1, str: ['-c', '--command'] },
  command: {},
  exec: { v: ['-a'] },
  time: { v: ['-f', '-o', '--format', '--output'] },
  nohup: {},
  env: { v: ['-u', '-C', '--unset', '--chdir'], str: ['-S', '--split-string'] },
  nice: { v: ['-n', '--adjustment'] },
  timeout: { v: ['-s', '-k', '--signal', '--kill-after'], pos: 1 },
  stdbuf: { v: ['-i', '-o', '-e', '--input', '--output', '--error'] },
  ionice: { v: ['-c', '-n', '-p', '--class', '--classdata', '--pid'] },
  taskset: { pos: 1 },
  chroot: { v: ['--userspec', '--groups'], pos: 1 },
  setsid: {},
  flock: { v: ['-w', '-E', '--timeout', '--wait', '--conflict-exit-code'], pos: 1, str: ['-c', '--command'] },
  unbuffer: {},
  watch: { v: ['-n', '--interval'], joinRest: true }, // watch runs the rest of the line with "sh -c"
  npx: { v: ['-p', '--package'] },
  bunx: {},
  pnpx: {},
  call: {},
  start: {},
  // 0.2.9: bash's eval runs its words joined with spaces as a command ("eval 'rm -rf x'", "eval rm -rf x").
  // "eval "$(ssh-agent)"" splits into the inner ssh-agent and passes as before.
  eval: { joinRest: true },
};
const isRedirect = (w) => /^([0-9]*|\*|&)[<>]/.test(w);
// How many words a redirection at ws[k] uses: "> out" and "2> err" are 2, "2>/dev/null" and ">out" are 1, not a redirection 0.
const redirectWidth = (ws, k) => (!isRedirect(ws[k]) ? 0 : /^([0-9]*|\*|&)[<>]+[&|]?$/.test(ws[k]) ? 2 : 1);
// True when only redirections (and their targets) are left from ws[j] on: "env > out", "env 2>&1".
function onlyRedirects(ws, j) {
  while (j < ws.length) {
    const r = redirectWidth(ws, j);
    if (!r) return false;
    j += r;
  }
  return true;
}

// Read one short-option word the way getopt and docker's flag parser do: letters run together ("-it" = -i -t);
// the first letter that takes a value ends the word, and the rest of the word is its value ("-uroot"), or the next
// word is ("-iu root"). v = letters that take a value, str = letters whose value is a command string ("env -iS 'cmd'").
// Returns { width } (words used), or { str } when a command-string option was found (str is null when nothing follows).
function shortOpt(ws, j, v, str) {
  const a = ws[j];
  for (let k = 1; k < a.length; k++) {
    const f = '-' + a[k];
    const rest = a.slice(k + 1);
    if (str && str.includes(f)) {
      if (rest) return { str: [rest, ...ws.slice(j + 1)].join(' ') };
      return { str: j + 1 < ws.length ? ws.slice(j + 1).join(' ') : null };
    }
    if (v.has(f)) return { width: rest ? 1 : 2 };
  }
  return { width: 1 };
}

// If ws[i] is a wrapper, find where the wrapped command starts. Returns { next } (index of the command),
// { str } (a command string to split again), or null (not a wrapper, or nothing after it: "env", "env 2>&1", "env > out", "nice").
function unwrap(ws, i) {
  const spec = Object.prototype.hasOwnProperty.call(WRAPPERS, baseName(ws[i])) ? WRAPPERS[baseName(ws[i])] : null;
  if (!spec) return null;
  const v = new Set(spec.v || []);
  const str = spec.str || [];
  let pos = spec.pos || 0;
  let j = i + 1;
  for (;;) {
    // options (and redirections, which may stand anywhere: "env > out cmd")
    while (j < ws.length) {
      const a = ws[j];
      const r = redirectWidth(ws, j);
      if (r) { j += r; continue; }
      if (a === '--') { j++; break; }
      if (a === '-') { j++; continue; } // "su - root", "env -"
      if (str.includes(a)) return j + 1 < ws.length ? { str: ws.slice(j + 1).join(' ') } : null;
      if (a.startsWith('--')) {
        const attached = str.find((s) => s.startsWith('--') && a.startsWith(s + '='));
        if (attached) return { str: [a.slice(attached.length + 1), ...ws.slice(j + 1)].join(' ') };
        j += a.includes('=') || !v.has(a) ? 1 : 2;
        continue;
      }
      if (!/^-./.test(a)) break;
      const s = shortOpt(ws, j, v, str); // "-u root", "-Eu root", "-uroot", "-iS 'cmd'", "-10", "-oL"
      if (s.str !== undefined) return s.str == null ? null : { str: s.str };
      j += s.width;
    }
    while (j < ws.length && redirectWidth(ws, j)) j += redirectWidth(ws, j);
    if (pos > 0 && j < ws.length) { j++; pos--; continue; }
    break;
  }
  if (onlyRedirects(ws, j)) return null;
  return spec.joinRest ? { str: ws.slice(j).join(' ') } : { next: j };
}

// Commands that run a command inside a container or on another computer:
// "docker exec [-it] <c> <cmd>", "docker compose exec <svc> <cmd>", "kubectl exec <pod> -- <cmd>", "ssh <host> '<cmd>'".
// Returns the words of the inner command, or null.
const CONTAINER_CLIS = new Set(['docker', 'podman', 'nerdctl']);
const COMPOSE_CLIS = new Set(['docker-compose', 'podman-compose']);
// Options that take a separate value, copied from each CLI's --help (test/cli-help/ keeps the copies; the tests compare
// both ways, so an option missing here or a yes/no option listed here fails the tests).
const DOCKER_GLOBAL_V = new Set(['-H', '--host', '--context', '-c', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey']);
const COMPOSE_GLOBAL_V = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '--ansi', '--progress', '--parallel']);
const DOCKER_EXEC_V = new Set(['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys']);
const COMPOSE_EXEC_V = new Set(['-e', '--env', '-u', '--user', '-w', '--workdir', '--index']);
const DOCKER_RUN_V = new Set([
  '-a', '--attach', '--add-host', '--annotation', '--blkio-weight', '--blkio-weight-device', '--cap-add', '--cap-drop', '--cgroup-parent',
  '--cgroupns', '--cidfile', '--cpu-count', '--cpu-percent', '--cpu-period', '--cpu-quota', '--cpu-rt-period', '--cpu-rt-runtime',
  '-c', '--cpu-shares', '--cpus', '--cpuset-cpus', '--cpuset-mems', '--detach-keys', '--device', '--device-cgroup-rule',
  '--device-read-bps', '--device-read-iops', '--device-write-bps', '--device-write-iops', '--dns', '--dns-option', '--dns-search',
  '--domainname', '--entrypoint', '-e', '--env', '--env-file', '--expose', '--gpus', '--group-add', '--health-cmd', '--health-interval',
  '--health-retries', '--health-start-interval', '--health-start-period', '--health-timeout', '-h', '--hostname', '--io-maxbandwidth',
  '--io-maxiops', '--ip', '--ip6', '--ipc', '--isolation', '-l', '--label', '--label-file', '--link', '--link-local-ip', '--log-driver',
  '--log-opt', '--mac-address', '-m', '--memory', '--memory-reservation', '--memory-swap', '--memory-swappiness', '--mount', '--name',
  '--network', '--network-alias', '--oom-score-adj', '--pid', '--pids-limit', '--platform', '-p', '--publish', '--pull', '--restart',
  '--runtime', '--security-opt', '--shm-size', '--stop-signal', '--stop-timeout', '--storage-opt', '--sysctl', '--tmpfs', '--ulimit',
  '-u', '--user', '--userns', '--uts', '-v', '--volume', '--volume-driver', '--volumes-from', '-w', '--workdir',
  // accepted but hidden from --help (test/cli-help/docker-run-hidden.txt)
  '--dns-opt', '--kernel-memory', '--net', '--net-alias',
]);
const COMPOSE_RUN_V = new Set([
  '--cap-add', '--cap-drop', '--entrypoint', '-e', '--env', '--env-from-file', '-l', '--label', '--name', '-p', '--publish', '--pull',
  '-u', '--user', '-v', '--volume', '-w', '--workdir',
]);
const KUBE_V = new Set([
  '-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user', '-s', '--server', '--as', '--as-group', '--token',
  '-c', '--container', '-f', '--filename', '--pod-running-timeout', '--request-timeout', '-l', '--selector',
]);
const SSH_V = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-P', '-p', '-Q', '-R', '-S', '-W', '-w']);

// Skip options (those in v take the next word as their value). Returns the index of the first plain word.
function skipOpts(args, j, v) {
  while (j < args.length && /^-./.test(args[j]) && args[j] !== '--') {
    const a = args[j];
    if (a.startsWith('--')) j += a.includes('=') || !v.has(a) ? 1 : 2;
    else j += shortOpt(args, j, v).width; // "-it", "-u root", "-uroot", "-itu root"
  }
  return j;
}

// "<sub> [opts] <target> <cmd...>" → the words of <cmd>
function afterTarget(args, j, v) {
  j = skipOpts(args, j, v);
  if (args[j] === '--') j++;
  const rest = args.slice(j + 1);
  return rest[0] === '--' ? rest.slice(1) : rest; // "ssh host -- cmd"
}

// "run [opts] <image> <args...>": with "--entrypoint <x>" the container runs "<x> <args...>", not <args>.
// "--entrypoint ''" clears it, so <args> is the command. A value with spaces is split into words
// (docker compose does; for plain docker it is the safer reading for a guard).
function runInner(args, j, v) {
  let ep = null;
  for (let k = j; k < args.length && /^-./.test(args[k]) && args[k] !== '--'; ) {
    const a = args[k];
    if (a === '--entrypoint') { ep = args[k + 1] == null ? '' : String(args[k + 1]); k += 2; continue; }
    if (a.startsWith('--entrypoint=')) { ep = a.slice('--entrypoint='.length); k++; continue; }
    k += a.startsWith('--') ? (!a.includes('=') && v.has(a) ? 2 : 1) : shortOpt(args, k, v).width;
  }
  const rest = afterTarget(args, j, v);
  if (ep == null || !ep.trim()) return rest;
  return [...ep.trim().split(/\s+/), ...rest];
}

function composeInner(args, j) {
  j = skipOpts(args, j, COMPOSE_GLOBAL_V);
  if (args[j] === 'exec') return afterTarget(args, j + 1, COMPOSE_EXEC_V);
  if (args[j] === 'run') return runInner(args, j + 1, COMPOSE_RUN_V);
  return null;
}

function innerCommand(name, args) {
  if (CONTAINER_CLIS.has(name)) {
    let j = skipOpts(args, 0, DOCKER_GLOBAL_V);
    if (args[j] === 'container') j++;
    if (args[j] === 'exec') return afterTarget(args, j + 1, DOCKER_EXEC_V);
    if (args[j] === 'run') return runInner(args, j + 1, DOCKER_RUN_V);
    if (args[j] === 'compose') return composeInner(args, j + 1);
    return null;
  }
  if (COMPOSE_CLIS.has(name)) return composeInner(args, 0);
  if (name === 'kubectl' || name === 'oc') {
    let j = skipOpts(args, 0, KUBE_V);
    if (args[j] !== 'exec') return null;
    const dd = args.indexOf('--', j + 1);
    if (dd >= 0) return args.slice(dd + 1); // "kubectl exec pod -- cmd"
    return afterTarget(args, j + 1, KUBE_V); // old form "kubectl exec pod cmd"
  }
  if (name === 'ssh') {
    // The rest is one command string run by the remote shell: "ssh host 'cd app && rm -rf x'".
    const rest = afterTarget(args, 0, SSH_V);
    return rest.length ? { str: rest.join(' ') } : null;
  }
  return null;
}

function baseName(word) {
  const w = String(word).replace(/\\/g, '/');
  return w.slice(w.lastIndexOf('/') + 1).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

// ---- 0.2.10: a second reading that follows the POSIX shell's quoting ----
// tokenize() above reads quotes simply and knows no backslash, so before 0.2.10 these passed unchecked:
// "git push origin main \<newline>--force" (the line goes on), "git commit -m "$(git reset --hard)"" (a command inside
// double quotes is still run), "\"" inside double quotes, and $'...' (bash decodes it: $'rm' is rm).
// segments() reads the line both ways and checks every command either reading finds. The old reading is kept as it was,
// so nothing that stopped before can pass now; PowerShell (where \ is not an escape) is still read by the old one.

// Bash's $'...': decode the escapes. i is the index of the opening quote. Returns { text, end } (end = index of the closing quote).
function decodeAnsiC(s, i) {
  let text = '';
  let k = i + 1;
  const SIMPLE = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
  for (; k < s.length && s[k] !== "'"; k++) {
    if (s[k] !== '\\' || k + 1 >= s.length) { text += s[k]; continue; }
    const c = s[++k];
    let m;
    if (Object.prototype.hasOwnProperty.call(SIMPLE, c)) text += SIMPLE[c];
    else if ((m = /^[0-7]{1,3}/.exec(s.slice(k)))) { text += String.fromCharCode(parseInt(m[0], 8) & 0xff); k += m[0].length - 1; }
    else if (c === 'x' && (m = /^[0-9A-Fa-f]{1,2}/.exec(s.slice(k + 1)))) { text += String.fromCharCode(parseInt(m[0], 16)); k += m[0].length; }
    else if ((c === 'u' || c === 'U') && (m = new RegExp('^[0-9A-Fa-f]{1,' + (c === 'u' ? 4 : 8) + '}').exec(s.slice(k + 1)))) {
      const cp = parseInt(m[0], 16);
      text += cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      k += m[0].length;
    } else if (c === 'c' && k + 1 < s.length) { text += String.fromCharCode(s[k + 1].charCodeAt(0) & 0x1f); k++; }
    else text += '\\' + c;
  }
  return { text, end: k };
}

// A here-document operator at the start of the text: "<<EOF", "<<-'EOF'", "<<\EOF", "<< E.F". m[1]/m[2] = quoted delimiter,
// m[3] = bare one (findClose and withoutCatHeredocs read it the same way, so both agree where a body ends).
const HEREDOC_OP = /^<<-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?[^\s;&|()<>'"]+))/;
// bash removes every backslash from the word: "<<E\OF" ends at a line "EOF" (0.2.10 final review).
const heredocDelim = (m) => (m[1] != null ? m[1] : m[2] != null ? m[2] : m[3].replace(/\\(.)/g, '$1'));
// withoutCatHeredocs drops a body only for these plain delimiters; any other shape is read as commands.
const PLAIN_DELIM = /^\\?[A-Za-z0-9_.-]+$/;
// "# ..." is a comment when it starts a word.
const startsWord = (s, k, start) => k === start || /[\s;&|()]/.test(s[k - 1]);
// $( inside "..." inside $( ... nests by calling findClose again; past this depth the line is not read (the caller stops it).
const MAX_SUBST_DEPTH = 50;

// "esac" ends a case only where a command starts (after ; & a line break or "in"); in "echo esac" it is an argument.
// When unsure the case stays open, so the substitution closes later (more is read), never earlier.
function atCommand(s, k, start) {
  let j = k - 1;
  while (j >= start && (s[j] === ' ' || s[j] === '\t')) j--;
  if (j < start) return true;
  if (/[;&\n]/.test(s[j])) return true;
  return j - 1 >= start && s.slice(j - 1, j + 1) === 'in' && (j - 2 < start || /[\s;&|()]/.test(s[j - 2]));
}

// The index of the "}" that closes "${" at s[i] (s[i] === '$'), or -1. Inside, "#" is not a comment and ")" does not
// close a substitution. The text of each $(...) inside is added to inners when given (bash runs it).
// 0.2.13 (#60): both callers throw on -1 (the line is "unreadable" and stopped). Reading on one character at a time
// searched to the end again from every "${", so "${X:-" repeated a few hundred KB took longer than the 10 s hook
// timeout, which turns every rule off. bash itself does not run a line with an unclosed "${" (a syntax error).
const UNCLOSED_PARAM = 'hadome: "${" is not closed';
function paramEnd(s, i, level = 0, inners) {
  let nest = 1;
  for (let k = i + 2; k < s.length; k++) {
    const c = s[k];
    if (c === '\\') { k++; continue; }
    if (c === "'") { const e = s.indexOf("'", k + 1); if (e < 0) return -1; k = e; continue; }
    if (c === '"') {
      for (k++; k < s.length && s[k] !== '"'; k++) {
        if (s[k] === '\\') k++;
        else if (s[k] === '$' && s[k + 1] === '(') {
          const e = findClose(s, k + 2, level + 1);
          if (e < 0) return -1;
          if (inners) inners.push(s.slice(k + 2, e));
          k = e;
        }
      }
      if (k >= s.length) return -1;
      continue;
    }
    if (c === '$' && s[k + 1] === '(') {
      const e = findClose(s, k + 2, level + 1);
      if (e < 0) return -1;
      if (inners) inners.push(s.slice(k + 2, e));
      k = e;
      continue;
    }
    if (c === '$' && s[k + 1] === '$') { k++; continue; }
    if (c === '$' && s[k + 1] === '{') { nest++; k++; continue; }
    if (c === '}' && --nest === 0) return k;
  }
  return -1;
}

// The index of the ")" that closes a "$(" whose text starts at s[start], or -1. Quotes, backslashes, nested
// parentheses, comments, case patterns ("case a in a) ...;; esac") and here-documents (whose body may hold any character)
// are skipped the way bash does. Throws when "$(" in double quotes is nested deeper than MAX_SUBST_DEPTH.
function findClose(s, start, level = 0) {
  if (level > MAX_SUBST_DEPTH) throw new Error('hadome: command substitutions nested too deep');
  let depth = 1;
  let cases = 0; // open "case ... esac": a ")" there ends a pattern, not the substitution
  let heredocs = []; // delimiters whose bodies start at the next line break
  for (let k = start; k < s.length; k++) {
    const c = s[k];
    if (c === '\\') { k++; continue; }
    // $'...' has its own escapes: in $'\' ) ' the quote after \ does not end it
    if (c === "'" && s[k - 1] === '$') { const e = decodeAnsiC(s, k).end; if (e >= s.length) return -1; k = e; continue; }
    if (c === "'") { const e = s.indexOf("'", k + 1); if (e < 0) return -1; k = e; continue; }
    // "$$" (the shell's PID) is one unit: in "$${" the "{" is a plain character, not "${"
    if (c === '$' && s[k + 1] === '$') { k++; continue; }
    // ${x:- #}: the "#" is not a comment
    if (c === '$' && s[k + 1] === '{') { const e = paramEnd(s, k, level); if (e < 0) throw new Error(UNCLOSED_PARAM); k = e; continue; }
    if (c === '"') {
      for (k++; k < s.length && s[k] !== '"'; k++) {
        if (s[k] === '\\') k++;
        else if (s[k] === '$' && s[k + 1] === '(') { const e = findClose(s, k + 2, level + 1); if (e < 0) return -1; k = e; }
      }
      if (k >= s.length) return -1;
      continue;
    }
    if (c === '#' && startsWord(s, k, start)) {
      const e = s.indexOf('\n', k);
      if (e < 0) return -1;
      k = e - 1;
      continue;
    }
    if (startsWord(s, k, start) && /^case(?=[\s;&|()]|$)/.test(s.slice(k, k + 5))) { cases++; k += 3; continue; }
    if (cases > 0 && startsWord(s, k, start) && atCommand(s, k, start) && /^esac(?=[\s;&|()]|$)/.test(s.slice(k, k + 5))) { cases--; k += 3; continue; }
    if (c === '<' && s[k + 1] === '<' && s[k + 2] !== '<') {
      const m = HEREDOC_OP.exec(s.slice(k));
      if (m) { heredocs.push(heredocDelim(m)); k += m[0].length - 1; continue; }
    }
    if (c === '\n' && heredocs.length) {
      for (const delim of heredocs) {
        let e = k;
        for (;;) {
          const next = s.indexOf('\n', e + 1);
          const line = s.slice(e + 1, next < 0 ? s.length : next);
          const bare = line.replace(/^\t+/, '').replace(/\r$/, '');
          if (bare === delim || bare.startsWith(delim + ')')) {
            // "EOF)" on one line: the delimiter ends the body and the ")" closes the substitution
            e = bare === delim ? (next < 0 ? s.length : next) - 1 : e + line.indexOf(delim) + delim.length;
            break;
          }
          if (next < 0) return -1;
          e = next;
        }
        k = e;
      }
      heredocs = [];
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      if (depth === 1 && cases > 0) continue; // "a)" in a case
      if (--depth === 0) return k;
    }
  }
  return -1;
}

// The text of each $(...) and `...` in s (bash runs them in double quotes and in unquoted here-document bodies).
function substitutions(s) {
  const out = [];
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '\\') { k++; continue; }
    if (s[k] === '$' && s[k + 1] === '(') {
      const e = findClose(s, k + 2);
      out.push(s.slice(k + 2, e < 0 ? s.length : e));
      if (e < 0) break;
      k = e;
    } else if (s[k] === '`') {
      let e = k + 1;
      while (e < s.length && s[e] !== '`') e += s[e] === '\\' ? 2 : 1;
      out.push(s.slice(k + 1, Math.min(e, s.length)).replace(/\\([\\`$])/g, '$1'));
      k = e;
    }
  }
  return out;
}

// The usual commit form "git commit -m "$(cat <<'EOF' ... EOF)"": the body only goes to cat, which prints it, so its words
// are not read as commands. Only this exact shape: cat is the first command, its line has one here-document and nothing
// after the delimiter (no "| sh", "; sh <<B"), and the end line is found. Otherwise the text is read as it is.
// An unquoted delimiter (<<EOF) still runs $(...) and `...` in the body: those are returned in extra.
// Returns { text, extra }.
function withoutCatHeredocs(text) {
  const m = /^\s*cat[ \t]+(<<-?[ \t]*(?:'[^'\n]*'|"[^"\n]*"|\\?[^\s;&|()<>'"]+))[ \t]*\r?\n/.exec(text);
  if (!m) return { text, extra: [] };
  const op = HEREDOC_OP.exec(m[1]);
  if (!op || op[0].length !== m[1].length) return { text, extra: [] };
  if (op[3] != null && !PLAIN_DELIM.test(op[3])) return { text, extra: [] }; // "<<E\OF": read it all as commands
  const delim = heredocDelim(op);
  const lines = text.slice(m[0].length).split('\n');
  let e = 0;
  const bare = (l) => l.replace(/^\t+/, '').replace(/\r$/, '');
  while (e < lines.length && bare(lines[e]) !== delim && !bare(lines[e]).startsWith(delim + ')')) e++;
  if (e >= lines.length) return { text, extra: [] }; // no end line: read it all as commands
  const body = lines.slice(0, e).join('\n');
  const quoted = op[1] != null || op[2] != null || op[3].startsWith('\\');
  const end = bare(lines[e]);
  const rest = [end.startsWith(delim + ')') ? end.slice(delim.length) : '', ...lines.slice(e + 1)].join('\n');
  return { text: 'cat\n' + rest, extra: quoted ? [] : substitutions(body) };
}

// "$IFS" (not "$IFSX") and a whole "${IFS}" / "${IFS<op>...}" ("${IFS:0:1}", "${IFS-}", "${IFS[0]}").
// "${#IFS}" and "${!IFS}" are not the separator.
const IFS_NAME = /^IFS(?![A-Za-z0-9_])/;
const IFS_PARAM = /^\$\{IFS(?:[^A-Za-z0-9_}][\s\S]*)?\}$/;

// Split a command line into tokens the way a POSIX shell quotes: backslash escapes, "\<newline>" joins lines,
// $'...' is decoded, and in double quotes \" \$ \` \\ are escapes. The text of each $(...) and `...` inside double quotes
// is added to inners (those commands are run too); the word keeps the raw text so a string run again is read again.
function tokenizePosix(cmd, inners) {
  const tokens = [];
  let cur = '';
  let hasCur = false;
  const push = () => {
    if (hasCur) tokens.push(cur);
    cur = '';
    hasCur = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    // a comment runs to the end of the line ("echo hi # it's" has no open quote)
    if (c === '#' && !hasCur && startsWord(cmd, i, 0)) {
      const e = cmd.indexOf('\n', i);
      if (e < 0) break;
      i = e - 1;
      continue;
    }
    if (c === '\\') {
      if (cmd[i + 1] === '\n') { i++; continue; }
      if (cmd[i + 1] === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
      if (i + 1 < cmd.length) { cur += cmd[++i]; hasCur = true; continue; }
      cur += c;
      hasCur = true;
      continue;
    }
    if (c === "'") {
      const e = cmd.indexOf("'", i + 1);
      cur += cmd.slice(i + 1, e < 0 ? cmd.length : e);
      hasCur = true;
      i = e < 0 ? cmd.length : e;
      continue;
    }
    // ${...} is part of one word ("#" inside is not a comment); a $(...) inside is still read
    // "$$" is one unit: in "$${" the "{" is a plain character
    if (c === '$' && cmd[i + 1] === '$') { cur += '$$'; hasCur = true; i++; continue; }
    // 0.2.11: an unquoted $IFS, ${IFS} or ${IFS:0:1} is the field separator (a space by default) and splits the word:
    // "rm${IFS}-rf${IFS}src" runs "rm -rf src". In quotes it stays one word ("$IFS" is handled in the double-quote branch).
    // The end of ${IFS...} is found with paramEnd (quotes and $(...) inside are read), so "${IFS:-'}'}" does not shift the reading.
    if (c === '$' && IFS_NAME.test(cmd.slice(i + 1, i + 5))) { push(); i += 3; continue; }
    if (c === '$' && cmd[i + 1] === '{') {
      const e = paramEnd(cmd, i, 0, inners);
      if (e < 0) throw new Error(UNCLOSED_PARAM);
      if (IFS_PARAM.test(cmd.slice(i, e + 1))) { push(); i = e; continue; }
      cur += cmd.slice(i, e + 1);
      hasCur = true;
      i = e;
      continue;
    }
    if (c === '$' && cmd[i + 1] === "'") {
      const d = decodeAnsiC(cmd, i + 1);
      cur += d.text;
      hasCur = true;
      i = d.end;
      continue;
    }
    if (c === '"' || (c === '$' && cmd[i + 1] === '"')) {
      if (c === '$') i++;
      hasCur = true;
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        const d = cmd[i];
        if (d === '\\' && i + 1 < cmd.length) {
          const n = cmd[i + 1];
          if (n === '\n') { i++; continue; }
          if (n === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
          if (n === '$' || n === '`' || n === '"' || n === '\\') { cur += n; i++; continue; }
          cur += d;
          continue;
        }
        if (d === '$' && cmd[i + 1] === '(') {
          const e = findClose(cmd, i + 2);
          const end = e < 0 ? cmd.length : e;
          const w = withoutCatHeredocs(cmd.slice(i + 2, end));
          inners.push(w.text, ...w.extra);
          cur += cmd.slice(i, end + 1);
          i = end;
          continue;
        }
        if (d === '`') {
          let e = i + 1;
          while (e < cmd.length && cmd[e] !== '`') e += cmd[e] === '\\' ? 2 : 1;
          inners.push(cmd.slice(i + 1, Math.min(e, cmd.length)).replace(/\\([\\`$])/g, '$1'));
          cur += cmd.slice(i, e + 1);
          i = e;
          continue;
        }
        cur += d;
      }
      continue;
    }
    if (c === ' ' || c === '\t') {
      push();
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '$(') {
      push();
      tokens.push({ sep: two });
      i++;
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r' || c === '(' || c === ')' || c === '`' || c === '{' || c === '}') {
      push();
      tokens.push({ sep: c });
      continue;
    }
    cur += c;
    hasCur = true;
  }
  push();
  return tokens;
}

// Split into simple commands. Each segment: { name, args } where name is the lowercased program name.
// Both readings are used (see tokenizePosix); a command found by both is listed once.
function segments(cmd) {
  const segs = [];
  segmentsInto(cmd, segs, 0, false);
  const posix = [];
  segmentsInto(cmd, posix, 0, true);
  const key = (s) => JSON.stringify([s.name, s.args]);
  const seen = new Set(segs.map(key));
  for (const s of posix) {
    const k = key(s);
    if (!seen.has(k)) { seen.add(k); segs.push(s); }
  }
  return segs;
}

// Words that run the output of a $(...) or `...` written right after them as a command: "$(echo rm -rf x)",
// "eval $(echo 'rm -rf x')", "sudo `printf 'rm -rf x'`". As with "echo ... | sh", only text written in the line is read.
const OUTPUT_RUNNERS = new Set(['eval', 'exec', 'command', 'sudo', 'doas', 'nohup', 'time', 'iex', 'invoke-expression']);
// Commands that run what a process substitution writes: "source <(echo 'rm -rf x')", "bash <(printf 'rm -rf x')".
const PROC_SUB_RUNNERS = new Set(['source', '.', ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']]);

function segmentsInto(cmd, segs, depth, posix) {
  const out = [];
  let words = [];
  let pipedIn = false; // the next group gets the output of the previous one through a single "|"
  let runsOutput = false; // the next group's output is run as a command (see OUTPUT_RUNNERS)
  const flush = (sep) => {
    if (words.length) out.push({ ws: words, pipedIn, runsOutput });
    const sub = sep === '$(' || sep === '`';
    const procSub = sep === '(' && words.length >= 2 && words[words.length - 1] === '<' && PROC_SUB_RUNNERS.has(baseName(words[0]));
    runsOutput = (sub && words.every((w) => OUTPUT_RUNNERS.has(baseName(w)))) || procSub;
    words = [];
    pipedIn = sep === '|';
  };
  const inners = [];
  const toks = posix ? tokenizePosix(cmd, inners) : tokenize(cmd);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (typeof t !== 'object') { words.push(t); continue; }
    // PowerShell "[scriptblock]::Create('rm -rf x')": the text in the parentheses is made into a command.
    if (t.sep === '(' && words.length && /\[scriptblock\]::create$/i.test(words[words.length - 1])) {
      const inner = [];
      let open = 1;
      for (k++; k < toks.length && open > 0; k++) {
        const u = toks[k];
        if (typeof u !== 'object') inner.push(u);
        else if (u.sep === '(' || u.sep === '$(') open++;
        else if (u.sep === ')') open--;
      }
      k--;
      if (depth < 3 && inner.length) segmentsInto(inner.join(' '), segs, depth + 1, posix);
      continue;
    }
    // PowerShell "iex ("rm -rf x")" / "Invoke-Expression -Command ('...')": the text in the parentheses is the command
    // string, so keep it with iex instead of splitting it off as a command of its own.
    if (t.sep === '(' && words.length && RUNS_STRING_PS.has(baseName(words[0])) && words.slice(1).every((w) => PS_COMMAND_PARAM.test(w))) {
      let open = 1;
      for (k++; k < toks.length && open > 0; k++) {
        const u = toks[k];
        if (typeof u !== 'object') words.push(u);
        else if (u.sep === '(' || u.sep === '$(') open++;
        else if (u.sep === ')') open--;
      }
      k--;
      continue;
    }
    flush(t.sep);
  }
  flush();
  for (let g = 0; g < out.length; g++) {
    addSegment(out[g].ws, segs, depth, posix);
    // 0.2.9: a fixed string piped into a shell is run as a command: "echo 'rm -rf x' | sh", "printf 'rm -rf x\n' | bash",
    // "'Remove-Item -Recurse x' | iex". Only the text written in the line is checked; "echo "$CMD" | sh" or
    // "cat script.sh | sh" have no text to read here and are not stopped (no guessing, no false alarms).
    if (depth < 3 && g + 1 < out.length && out[g + 1].pipedIn && readsCommandsFromStdin(out[g + 1].ws)) {
      const text = pipedText(out[g].ws);
      if (text) segmentsInto(text, segs, depth + 1, posix);
    }
    // 0.2.10: "$(echo 'rm -rf x')", "eval $(printf 'rm -rf x')", "source <(echo 'rm -rf x')" run the text that is written.
    if (depth < 3 && out[g].runsOutput) {
      const text = pipedText(out[g].ws);
      if (text) segmentsInto(text, segs, depth + 1, posix);
    }
  }
  // 0.2.10: commands in $(...) and `...` inside double quotes are run too ("git commit -m "$(git reset --hard)"").
  // Each inner text is shorter than this one and findClose stops past MAX_SUBST_DEPTH levels, so they are read at the same
  // depth: the limit of 3 is for strings run again (bash -c, eval ...), and "$("$("$("$("$(rm -rf x)")")")")" runs rm too.
  for (const inner of inners) segmentsInto(inner, segs, depth, posix);
}

// PowerShell commands that run a string as a command, and the -Command parameter (any prefix of it, any case).
const RUNS_STRING_PS = new Set(['iex', 'invoke-expression']);
const PS_COMMAND_PARAM = /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i;

// The first word of a simple command after VAR=1 prefixes and wrappers ("sudo sh" → index of "sh"), or -1.
function commandStart(ws) {
  let i = 0;
  while (i < ws.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) { i++; continue; }
    if (redirectWidth(ws, i)) { i += redirectWidth(ws, i); continue; }
    const u = unwrap(ws, i);
    if (u && u.next != null) { i = u.next; continue; }
    if (u) return -1; // a wrapper with its own command string ("su -c ..."): not reading from the pipe
    break;
  }
  return i < ws.length ? i : -1;
}

// True when the command runs what comes in on its input as commands: "sh", "bash -s", "sudo bash", "pwsh -Command -", "iex".
function readsCommandsFromStdin(ws) {
  const i = commandStart(ws);
  if (i < 0) return false;
  const name = baseName(ws[i]);
  const args = withoutRedirectWords(ws.slice(i + 1));
  if (RUNS_STRING_PS.has(name)) return args.length === 0;
  if (POSIX_SHELLS.has(name)) return shellCommandString(name, args) == null && args.every((a) => a.startsWith('-') || a.startsWith('+'));
  if (PS_SHELLS.has(name)) {
    const k = args.findIndex((a) => /^-(c|command|cmd|f|file)$/i.test(a));
    return k < 0 ? args.every((a) => a.startsWith('-')) : args[k + 1] === '-';
  }
  return false;
}

function withoutRedirectWords(ws) {
  const out = [];
  for (let j = 0; j < ws.length; ) {
    const r = redirectWidth(ws, j);
    if (r) { j += r; continue; }
    out.push(ws[j]);
    j++;
  }
  return out;
}

// The text a command writes, when it is written in the line itself: "echo [-n|-e] <text...>", "printf <format> [args...]",
// "Write-Output <text>", or a PowerShell string on its own ("'Remove-Item -Recurse x' | iex"). Otherwise null.
function pipedText(ws) {
  const i = commandStart(ws);
  if (i < 0) return null;
  const name = baseName(ws[i]);
  const args = withoutRedirectWords(ws.slice(i + 1));
  const unescape = (s) => s.replace(/\\[nr]/g, '\n').replace(/\\t/g, ' ');
  if (name === 'echo' || name === 'write-output' || name === 'write') {
    let j = 0;
    while (j < args.length && /^-[neE]+$/.test(args[j])) j++;
    return args.length > j ? unescape(args.slice(j).join(' ')) : null;
  }
  if (name === 'printf') {
    const a = args[0] === '--' ? args.slice(1) : args;
    if (!a.length) return null;
    // "printf '%s\n' 'rm -rf x'": the arguments are the text; "printf 'rm -rf x\n'": the format is.
    return unescape(/%/.test(a[0]) && a.length > 1 ? a.slice(1).join('\n') : a[0]);
  }
  // a quoted string alone (it has a space, so it was quoted): PowerShell writes it to the pipe
  if (ws.length === 1 && /\s/.test(ws[0])) return ws[0];
  return null;
}

// Shells that run a command string: "bash -c '<cmd>'", "sh -lc '<cmd>'", "pwsh -Command <cmd>", "cmd /c <cmd>".
// Returns the command string, or null.
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const PS_SHELLS = new Set(['powershell', 'pwsh']);
function shellCommandString(name, args) {
  if (POSIX_SHELLS.has(name)) {
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (/^[-+][oO]$/.test(a)) { k++; continue; } // "-o pipefail" takes a value
      if (!a.startsWith('-')) return null; // a script file, not -c
      if ((a === '-c' || (/^-[A-Za-z]+$/.test(a) && a.includes('c'))) && k + 1 < args.length) return args[k + 1];
    }
    return null;
  }
  if (PS_SHELLS.has(name)) {
    const k = args.findIndex((a) => /^-(c|command|cmd)$/i.test(a));
    if (k >= 0 && k + 1 < args.length) return args.slice(k + 1).join(' ');
    return null;
  }
  if (name === 'cmd') {
    const k = args.findIndex((a) => /^\/[ck]$/i.test(a));
    if (k >= 0 && k + 1 < args.length) return args.slice(k + 1).join(' ');
  }
  return null;
}

// xargs options that take a separate value ("-n 1", "-I {}"). Case matters: lowercase -i/-l/-e only take an attached value, -p takes none.
const XARGS_VALUE_FLAGS = new Set(['-n', '-I', '-L', '-P', '-d', '-s', '-E', '-a', '--max-args', '--replace', '--max-lines', '--max-procs', '--delimiter', '--arg-file', '--eof', '--max-chars']);
const FIND_EXEC = ['-exec', '-execdir', '-ok', '-okdir'];
// A guard against crafted, deeply nested commands. Only nested expansions count toward it: the top level grows
// with the text length only, so a long script is still checked to its end.
const MAX_SEGMENTS = 5000;

function addSegment(ws, segs, depth, posix) {
  if (depth > 0 && segs.length >= MAX_SEGMENTS) return;
  let i = 0;
  let envAt = -1; // where the last "env" wrapper was
  // skip VAR=value prefixes and wrappers (and their short flags, e.g. "npx -y")
  while (i < ws.length) {
    const w = ws[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
    // a redirection before the command ("> out rm -rf x", "2>/dev/null rm -rf x") is not the command
    if (redirectWidth(ws, i)) { i += redirectWidth(ws, i); continue; }
    // "env 2>&1" is env itself (prints everything), not a wrapper around "2>"
    const u = unwrap(ws, i);
    if (u && u.str != null) {
      if (depth < 3) segmentsInto(u.str, segs, depth + 1, posix);
      return;
    }
    if (u) {
      if (baseName(w) === 'env') envAt = i;
      i = u.next;
      continue;
    }
    if ((baseName(w) === 'pnpm' || baseName(w) === 'yarn') && ws[i + 1] === 'dlx') { i += 2; continue; }
    break;
  }
  const rest = ws.slice(i);
  // "env FOO=1" (only settings, no command after them) is env itself: it prints the environment.
  if (envAt >= 0 && onlyRedirects(rest, 0)) {
    segs.push({ name: 'env', args: ws.slice(envAt + 1) });
    return;
  }
  if (!rest.length) return;
  const seg = { name: baseName(rest[0]), args: rest.slice(1) };
  segs.push(seg);
  if (depth >= 3) return; // nested at most 3 levels deep
  // Commands run by another command: "xargs rm -rf", "find . -exec rm -rf {} +". Check them as their own segments too.
  if (seg.name === 'xargs') {
    let j = 0;
    while (j < seg.args.length && /^-/.test(seg.args[j])) {
      j += XARGS_VALUE_FLAGS.has(seg.args[j]) ? 2 : 1;
    }
    if (j < seg.args.length) addSegment(seg.args.slice(j), segs, depth + 1, posix);
  } else if (seg.name === 'find') {
    seg.args.forEach((a, k) => {
      if (!FIND_EXEC.includes(a)) return;
      const inner = [];
      // 0.2.13 (#60): read on from k without copying the rest of the words (a copy for every -exec grew with the square
      // of the length: "find . -exec " repeated 400KB took seconds)
      for (let j = k + 1; j < seg.args.length; j++) {
        const x = seg.args[j];
        if (x === ';' || x === '\\;' || x === '+' || x === '{}' || FIND_EXEC.includes(x)) break;
        inner.push(x);
      }
      if (inner.length) addSegment(inner, segs, depth + 1, posix);
    });
  } else {
    const wrapped = innerCommand(seg.name, seg.args);
    if (Array.isArray(wrapped)) {
      if (wrapped.length) addSegment(wrapped, segs, depth + 1, posix);
      return;
    }
    if (wrapped && wrapped.str) {
      segmentsInto(wrapped.str, segs, depth + 1, posix);
      return;
    }
    // 0.2.9: PowerShell "iex 'Remove-Item -Recurse x'" / "Invoke-Expression -Command '...'" runs the string.
    // "iex $cmd" has only a variable name, which is not a command, so it is not stopped.
    if (RUNS_STRING_PS.has(seg.name)) {
      const text = seg.args.filter((a) => !PS_COMMAND_PARAM.test(a)).join(' ');
      if (text) segmentsInto(text, segs, depth + 1, posix);
      return;
    }
    const inner = shellCommandString(seg.name, seg.args);
    if (inner) segmentsInto(inner, segs, depth + 1, posix);
    // 0.2.9: "bash <<< 'rm -rf x'" feeds a fixed string to the shell, the same as "echo 'rm -rf x' | bash".
    else if (POSIX_SHELLS.has(seg.name)) {
      const k = seg.args.findIndex((a) => a.startsWith('<<<'));
      const text = k < 0 ? '' : seg.args[k] === '<<<' ? seg.args[k + 1] : seg.args[k].slice(3);
      if (text) segmentsInto(text, segs, depth + 1, posix);
    }
  }
}

// .env style secret files: ".env", ".env.local", ".env.production", "prod.env" ... but not the shareable templates.
const ENV_TEMPLATE = /\.(example|sample|template|dist|defaults?|schema)$/i;
function isEnvFile(p) {
  if (!p) return false;
  const name = String(p).replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/[*?[\]]/g, '');
  if (ENV_TEMPLATE.test(name)) return false;
  return name === '.env' || name.startsWith('.env.') || /.\.env$/.test(name);
}

// Message language: "ja" or "en".
// Order: "lang" in .hadome/allow.json, then the HADOME_LANG environment variable, then the computer's locale
// (a Japanese locale gives "ja", anything else "en"). LANG is not used: Git Bash on Japanese Windows sets it to en_US.
function pickLang(fromAllow) {
  const norm = (v) => {
    const s = String(v || '').trim().toLowerCase();
    if (s.startsWith('ja')) return 'ja';
    if (s.startsWith('en')) return 'en';
    return '';
  };
  const a = norm(fromAllow);
  if (a) return a;
  const e = norm(process.env.HADOME_LANG);
  if (e) return e;
  let loc = '';
  try {
    loc = Intl.DateTimeFormat().resolvedOptions().locale || '';
  } catch {
    loc = '';
  }
  return /^ja\b/i.test(loc) ? 'ja' : 'en';
}

module.exports = {
  DATA_DIR_NAME,
  pickLang,
  readStdinJson,
  projectDir,
  dataDir,
  safeId,
  sessionEventsFile,
  appendEvent,
  readJsonLines,
  writeAtomic,
  tokenize,
  segments,
  baseName,
  isEnvFile,
  // value-taking option lists, for the tests that compare them with the CLIs' --help (test/cli-help/)
  VALUE_OPTIONS: {
    docker: DOCKER_GLOBAL_V,
    'docker run': DOCKER_RUN_V,
    'docker exec': DOCKER_EXEC_V,
    'docker compose': COMPOSE_GLOBAL_V,
    'docker compose run': COMPOSE_RUN_V,
    'docker compose exec': COMPOSE_EXEC_V,
    env: new Set([...WRAPPERS.env.v, ...WRAPPERS.env.str]),
  },
};
