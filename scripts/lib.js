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

// A here-document operator at s[i] ("<<EOF", "<<-'EOF'", "<<\EOF", "<< E.F", "<<"E"OF", "<<$'EOF'"). Every caller reads
// it here, so all agree where a body ends. The usual words are read the way bash 5.3 reads them (heredocSplit stops a
// line whose word this may read differently: endWordSure, #66 review 2): unquoted parts, '...', "...",
// $'...' (escapes decoded) and $"..." are joined up to a blank or one of ;&|()<> and the quotes are taken off
// ("<<"E"OF", "<<E'O'F" and "<<$'EOF'" all end at a line "EOF"); bash removes every backslash outside quotes ("<<E\OF"
// ends at "EOF", 0.2.10 final review). 0.2.15 (#66 review): reading only the first quoted part ("E") found no end line,
// so the line after "EOF" was not read apart. Any quote or backslash in the word: the body is not expanded (quoted).
// Returns { len, raw, delim, quoted } (len = characters from "<<" to the end of the word), or null: no word, a quote
// that is not closed on its line, or a word longer than limit characters.
function heredocOp(s, i = 0, limit = Infinity) {
  if (s[i] !== '<' || s[i + 1] !== '<') return null;
  let k = i + 2;
  if (s[k] === '-') k++;
  while (s[k] === ' ' || s[k] === '\t') k++;
  const start = k;
  const stop = Math.min(s.length, start + limit);
  let delim = '';
  let quoted = false;
  // the index of the quote that closes one opened at s[j] (a backslash escapes when esc), or -1 (none on this line
  // before end)
  const close = (j, q, esc, end = stop) => {
    for (let e = j + 1; e < end; e++) {
      if (s[e] === '\n') return -1;
      if (esc && s[e] === '\\') { e++; continue; }
      if (s[e] === q) return e;
    }
    return -1;
  };
  // $(...), $((...)), ${...} and `...` in the word are kept as they are written, quotes and blanks inside too (bash 5.3:
  // "<<E$(x y)" ends at a line "E$(x y)"). The index of the closing character, or -1: none on this line within SPAN_MAX
  // characters (bounded, so a line of many "<<E$(" is not searched to its end from each one; a quote inside is searched
  // within the same bound, #66 review 2: "<<E$(" repeated and one far '"' searched to the quote from each "<<").
  const span = (j, open, end) => {
    let depth = 0;
    const last = Math.min(stop, j + SPAN_MAX);
    for (let e = j; e < last; e++) {
      const d = s[e];
      if (d === '\n') return -1;
      if (d === '\\') { e++; continue; }
      if (open !== end && (d === "'" || d === '"')) { const f = close(e, d, d === '"', last); if (f < 0) return -1; e = f; continue; }
      if (d === end && open !== end) { if (--depth === 0) return e; continue; }
      if (d === end && e > j) return e;
      if (d === open) depth++;
    }
    return -1;
  };
  while (k < stop && !/[\s;&|()<>]/.test(s[k])) {
    const c = s[k];
    if ((c === '$' && (s[k + 1] === '(' || s[k + 1] === '{')) || c === '`') {
      const e = c === '`' ? span(k, '`', '`') : s[k + 1] === '(' ? span(k + 1, '(', ')') : span(k + 1, '{', '}');
      if (e < 0) return null;
      delim += s.slice(k, e + 1);
      k = e + 1;
    } else if (c === '\\' && s[k + 1] === '\n') {
      k += 2; // bash takes "\" + line break out before reading the word ("<<E\" + line break + "OF" ends at "EOF")
    } else if (c === '\\') {
      quoted = true;
      if (k + 1 < stop && s[k + 1] !== '\n') { delim += s[k + 1]; k += 2; } else { delim += c; k++; }
    } else if (c === '$' && s[k + 1] === "'") {
      const e = close(k + 1, "'", true);
      if (e < 0) return null;
      delim += decodeAnsiC(s.slice(k + 1, e + 1), 0).text;
      quoted = true;
      k = e + 1;
    } else if (c === "'") {
      const e = close(k, "'", false);
      if (e < 0) return null;
      delim += s.slice(k + 1, e);
      quoted = true;
      k = e + 1;
    } else if (c === '"' || (c === '$' && s[k + 1] === '"')) {
      const q = c === '"' ? k : k + 1;
      const e = close(q, '"', true);
      if (e < 0) return null;
      // in "...", a backslash escapes only $ ` " \ (bash: "a\"b" ends at a"b, "a\xb" at a\xb)
      delim += s.slice(q + 1, e).replace(/\\([$`"\\])/g, '$1');
      quoted = true;
      k = e + 1;
    } else { delim += c; k++; }
  }
  if (k === start || (k >= stop && stop < s.length)) return null;
  // bash keeps the word as a C string: a NUL from $'\x00' or $'\0' ends it ("<<$'E\x00F'" ends at a line "E")
  const nul = delim.indexOf('\0');
  if (nul >= 0) delim = delim.slice(0, nul);
  return { len: k - i, raw: s.slice(start, k), delim, quoted };
}
const SPAN_MAX = 256;
// withoutCatHeredocs and heredocBodiesOut drop a body only for these plain words (the shapes before 0.2.15); any other
// shape is read as commands there.
// #66 review 2: no $ ` or \ in "..." ("<<"$(echo ")")"": bash reads the $( ... ) inside as one unit).
const PLAIN_OP = /^(?:'[^'\n]*'|"[^"\n$`\\]*"|\\?[A-Za-z0-9_.-]+)$/;
// "# ..." is a comment when it starts a word.
const startsWord = (s, k, start) => k === start || /[\s;&|()]/.test(s[k - 1]);
// $( inside "..." inside $( ... nests by calling findClose again; past this depth the line is not read (the caller stops it).
const MAX_SUBST_DEPTH = 50;

// 0.2.17 (#69, review 7): bash takes "\" + line break out before it reads a line, so "<\" + line break + "<EOF" is a
// here-document, while every reader here looks for "<<" as it is written. A line with "<", "\" + line break and "<" and a
// line after it is stopped (heredocSplit throws, heredocBodiesOut gives up). Quotes are not read for it: a body may hold
// any quote, so where a quote ends cannot be told before the bodies are found. "\" + CR + line break too (bash 5.3.9 on
// Windows joins it as well).
// 0.2.17 (#69, review 8): "\" + line break between "<<" and "-", between "-" and the word, or among the blanks before
// the word ("<<\" + line break + "-EOF" is "<<-EOF" in bash, "<<\" + line break + " EOF" is "<< EOF") is stopped the
// same way (a line after it); "<<\" + line break + "EOF" too (one simple rule on the safe side).
const SPLIT_LT = /<(?:\\\r?\n)+<|<<-?(?:[ \t]|\\\r?\n)*\\\r?\n/;
// 0.2.17 (#69, review 7): bash reads the body of a here-document whose word is not quoted with "\" + line break taken out
// and compares the joined line with the end word: "EO\" + line break + "F" ends the body, "x\" + line break + "EOF" does
// not. Whether a line ending in several backslashes is joined is not simple (bash 5.3.9: 1, 2 and 5 backslashes join,
// 3 and 4 do not; "\" + CR joins too; the tabs of "<<-" come off the joined line's start only), so it is not followed:
// any line ending in "\" is taken as maybe joined, with all of its last backslashes taken out (the end word of a word
// without quotes has no backslash). The readers here compare each line as it is written. Returns true when bash may end
// the body at another line than that one (from = index of the first body line, at = index of the end line found as
// written): the line before the end line ends in "\", or some lines ending in "\" before it joined with the line after
// them make the end word. The caller stops the line then (one reading, the safe side). paren: a line that starts with
// the word and ")" ends it too (findClose). Each line is joined backwards at most once (the work stays linear).
// 0.2.17 (review 8): counted from the line's end, not a regular expression (/\\+\r?$/ went back from every start in a
// long run of "\" ending in another character: 100KB took 13.7 s, past the hook's 10 s). The index where the last run of
// "\" (before an optional CR) starts, or -1 (the line does not end in "\").
function contEnd(line) {
  let e = line.length;
  if (line[e - 1] === '\r') e--;
  let i = e;
  while (i > 0 && line[i - 1] === '\\') i--;
  return i < e ? i : -1;
}
function joinedEndDiffers(s, from, at, delim, dash, paren = false) {
  const lineEnd = s.indexOf('\n', at);
  if (!/\\\r?\n/.test(s.slice(from, lineEnd < 0 ? s.length : lineEnd + 1))) return false;
  if (at > from && contEnd(s.slice(s.lastIndexOf('\n', at - 2) + 1, at - 1)) >= 0) return true;
  const L = delim.length + 2; // enough of the joined line to tell "EOF", "EOF\r" and "EOF)" apart
  const ends = (t, longer) => {
    const bare = t.replace(/\r$/, '');
    return (!longer && bare === delim) || (paren && bare.startsWith(delim + ')'));
  };
  let chain = []; // the lines just before, each ending in "\" (the backslashes and CR taken out)
  for (let p = from; p < at; ) {
    const next = s.indexOf('\n', p);
    const line = s.slice(p, next);
    p = next + 1;
    const m = contEnd(line);
    if (m >= 0) { chain.push(line.slice(0, m)); continue; }
    if (!chain.length) continue;
    // the joined line, its leading tabs counted apart (lead) when "<<-" takes them off, the rest cut to L characters
    let lead = dash ? /^\t*/.exec(line)[0].length : 0;
    let body = line.slice(lead, lead + L + 1);
    let longer = line.length - lead > L + 1;
    for (let q = chain.length - 1; q >= 0; q--) {
      const a = chain[q];
      const la = dash ? /^\t*/.exec(a)[0].length : 0;
      if (dash && la === a.length) { lead += la; } else {
        const t = a.slice(la) + '\t'.repeat(Math.min(lead, L + 1)) + body;
        longer = longer || t.length > L + 1;
        body = t.slice(0, L + 1);
        lead = la;
      }
      if (ends(body, longer)) return true;
    }
    chain = [];
  }
  return false;
}
const UNREAD_WORD = 'hadome: a here-document end word that is not read the way bash reads it';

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
// 0.2.17 (#69, review 10 HIGH): bash 5.3 runs the inside of "${ command; }" and "${| command; }" in the current shell:
// "${" followed by a space, a tab, a line break or "|" (bash 5.3.9: only those four of the 127 ASCII characters, unquoted
// and in double quotes). Every version up to 0.2.16 read it as a parameter, so "echo "${ rm -rf src; }"" passed. It is
// not read (finding its "}" needs the commands inside read): the line is stopped, wherever bash expands it (outside
// quotes, in double quotes, in the body of a here-document whose word is not quoted). "\" + line break is taken out
// first, as bash does ("$\" + line break + "{ cmd; }" runs too); a CR after "${" is stopped as well (the safe side).
// "$${ x; }" in double quotes or in a body is stopped too (bash reads "$$" there, but the rule stays one simple rule).
const FUNSUB = 'hadome: "${ command; }" (bash 5.3 runs the inside) is not read';
function funsubAt(s, k) {
  let j = k + 1;
  const cont = () => {
    while (s[j] === '\\' && (s[j + 1] === '\n' || (s[j + 1] === '\r' && s[j + 2] === '\n'))) j += s[j + 1] === '\n' ? 2 : 3;
  };
  cont();
  if (s[j] !== '{') return false;
  j++;
  cont();
  return j < s.length && /[ \t\r\n|]/.test(s[j]);
}
// throws for "${ command; }" at s[k] (s[k] === '$')
function noFunsub(s, k) {
  if (funsubAt(s, k)) throw new Error(FUNSUB);
}
const isFunsubError = (e) => !!e && e.message === FUNSUB;
function paramEnd(s, i, level = 0, inners) {
  noFunsub(s, i);
  let nest = 1;
  for (let k = i + 2; k < s.length; k++) {
    const c = s[k];
    if (c === '\\') { k++; continue; }
    if (c === "'") { const e = s.indexOf("'", k + 1); if (e < 0) return -1; k = e; continue; }
    if (c === '$') noFunsub(s, k);
    if (c === '"') {
      for (k++; k < s.length && s[k] !== '"'; k++) {
        if (s[k] === '\\') k++;
        else if (s[k] === '$' && s[k + 1] === '(') {
          const e = findClose(s, k + 2, level + 1);
          if (e < 0) return -1;
          if (inners) inners.push(s.slice(k + 2, e));
          k = e;
        } else if (s[k] === '$') noFunsub(s, k);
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
    if (c === '$') noFunsub(s, k); // 0.2.17 (#69, review 10): "${ cmd; }"
    // "$$" (the shell's PID) is one unit: in "$${" the "{" is a plain character, not "${"
    if (c === '$' && s[k + 1] === '$') { k++; continue; }
    // ${x:- #}: the "#" is not a comment
    if (c === '$' && s[k + 1] === '{') { const e = paramEnd(s, k, level); if (e < 0) throw new Error(UNCLOSED_PARAM); k = e; continue; }
    if (c === '"') {
      for (k++; k < s.length && s[k] !== '"'; k++) {
        if (s[k] === '\\') k++;
        else if (s[k] === '$' && s[k + 1] === '(') { const e = findClose(s, k + 2, level + 1); if (e < 0) return -1; k = e; }
        else if (s[k] === '$') noFunsub(s, k);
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
      const m = heredocOp(s, k);
      // #66 review 5: only "<<-" takes the tabs off the end line
      if (m) { heredocs.push({ delim: m.delim, dash: s[k + 2] === '-', quoted: m.quoted }); k += m.len - 1; continue; }
    }
    if (c === '\n' && heredocs.length) {
      for (const { delim, dash, quoted } of heredocs) {
        let e = k;
        const from = k + 1;
        for (;;) {
          const next = s.indexOf('\n', e + 1);
          const line = s.slice(e + 1, next < 0 ? s.length : next);
          const bare = (dash ? line.replace(/^\t+/, '') : line).replace(/\r$/, '');
          if (bare === delim || bare.startsWith(delim + ')')) {
            // 0.2.17 (#69): bash may end the body at another line ("\" + line break joined): not read
            if (!quoted && joinedEndDiffers(s, from, e + 1, delim, dash, true)) throw new Error(UNREAD_WORD);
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
  const op = heredocOp(m[1]);
  if (!op || op.len !== m[1].length) return { text, extra: [] };
  if (!PLAIN_OP.test(op.raw)) return { text, extra: [] }; // "<<E\OF": read it all as commands
  const delim = op.delim;
  const lines = text.slice(m[0].length).split('\n');
  let e = 0;
  const dash = /^<<-/.test(m[1]); // #66 review 5: only "<<-" takes the tabs off the end line
  const bare = (l) => (dash ? l.replace(/^\t+/, '') : l).replace(/\r$/, '');
  while (e < lines.length && bare(lines[e]) !== delim && !bare(lines[e]).startsWith(delim + ')')) e++;
  if (e >= lines.length) return { text, extra: [] }; // no end line: read it all as commands
  // (0.2.17 #69: a body that bash ends at another line, "\" + line break joined, is not checked here: findClose throws
  // for it first, so the split reading stops the line)
  const body = lines.slice(0, e).join('\n');
  const quoted = op.quoted;
  // 0.2.17 (#69, review 10): a "${ cmd; }" in an unquoted body is stopped here too (this reading takes the body out, and
  // the line read again without top-level bodies comes back through here); only that error is passed on
  if (!quoted) {
    try {
      bodyRuns(body);
    } catch (err) {
      if (isFunsubError(err)) throw err;
    }
  }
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
    if (c === '$') noFunsub(cmd, i); // 0.2.17 (#69, review 10): "${ cmd; }"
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
        if (d === '$') noFunsub(cmd, i); // 0.2.17 (#69, review 10): "${ cmd; }" in double quotes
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

// ---- 0.2.14 (#64): a second try for lines that could not be read ----
// 0.2.13 stops a line with an unclosed "${" (bash does not run it). Two kinds of ordinary lines were caught by that:
// (1) a here-document at the top of the line whose body is text, not commands ("cat <<'EOF' > a.md" with "${" in the body);
// (2) PowerShell's escaped dollar ("`${"), which is a plain "$" there, not the start of "${".
// readAgain() is used only when segments() threw, so a line that was read before is read exactly as before. It returns the
// segments of the line read the second way, or null (still unreadable). Every part that is not dropped is read as strictly
// as before, so the second try can only let through text that bash or PowerShell does not run as commands.

// Commands whose input is data or a program in another language, never shell commands. Their output must not go on
// to another command ("cat <<'EOF' | sh" is not let through: a "|" after the operator gives up).
// (0.2.14 review: git and sort are not here. git runs commands from its options ("-c alias.x='!sh'"), so only
// "git commit -F -" is taken, by gitCommitFromStdin; sort runs a program with --compress-program.)
const HEREDOC_DATA_SINKS = new Set(['cat', 'tee', 'node', 'bun', 'deno', 'python', 'python3', 'py', 'ruby', 'perl', 'jq', 'wc', 'head', 'tail', 'base64']);
// A program read from the body is checked the way the same program on the command line is ("node - <<'EOF'" with
// console.log(process.env) is checked like node -e). Only for the second try: the first reading is unchanged.
const HEREDOC_CODE_FLAG = { node: '-e', bun: '-e', ruby: '-e', perl: '-e', deno: 'eval', python: '-c', python3: '-c', py: '-c' };

// The command that gets the here-document, or '' when it is not one of HEREDOC_DATA_SINKS in a safe form.
// A program run from the body ("node -", "python3 -") is the body itself; with a program in the words ("python3 -c
// '...os.system(sys.stdin.read())'", "node script.js") the body is input that the program may run, so it is not dropped.
// text = the whole simple command (every word to the end of its line, 0.2.14 review: words after the operator count too,
// "python3 <<'EOF' -c '...'"); the here-document operators themselves are left out.
function heredocSink(text) {
  const raw = tokenize(text).filter((t) => typeof t === 'string');
  const ws = [];
  for (let j = 0; j < raw.length; j++) {
    if (/^<<<?-?$/.test(raw[j])) { j++; continue; } // "<< EOF", "<<- EOF", "<<< text"
    if (raw[j].startsWith('<<')) continue; // "<<EOF", "<<-EOF" (quotes are already taken off)
    ws.push(raw[j]);
  }
  let i = 0;
  let assigns = 0;
  while (i < ws.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i]) || redirectWidth(ws, i))) {
    if (!redirectWidth(ws, i)) assigns++;
    i += redirectWidth(ws, i) || 1;
  }
  if (i >= ws.length) return '';
  // 0.2.14 review 2: a setting before the command (NODE_OPTIONS, PERL5OPT, RUBYOPT, LD_PRELOAD, GIT_EDITOR ...) can
  // make it run something else: the body is kept for every command
  if (assigns) return '';
  const name = baseName(ws[i]);
  if (name === 'git') return !assigns && gitCommitFromStdin(withoutRedirectWords(ws.slice(i + 1))) ? 'git' : '';
  if (!HEREDOC_DATA_SINKS.has(name)) return '';
  if (Object.prototype.hasOwnProperty.call(HEREDOC_CODE_FLAG, name)) {
    const args = withoutRedirectWords(ws.slice(i + 1));
    if (!args.every((a) => a === '-' || (/^-[A-Za-z]+$/.test(a) && !/[cepr]/i.test(a.slice(1))))) return '';
  }
  return name;
}

// "git commit ... -F -" / "--file=-" / "--file -": the body is the commit message. Not when any word sets config
// ("-c", "--config-env") or holds "!" (a shell alias), and not with options before "commit" other than -C <dir> / -P.
function gitCommitFromStdin(args) {
  if (args.some((a) => /^-c/.test(a) || a.startsWith('--config-env') || a.includes('!'))) return false;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '-C') i += 2;
    else if (args[i] === '-P' || args[i] === '--no-pager') i++;
    else return false;
  }
  if (args[i] !== 'commit') return false;
  const r = args.slice(i + 1);
  // 0.2.14 review 2: only these options after "commit". "-e" / "--edit" (and any option not listed) can open an editor,
  // and with "export GIT_EDITOR=sh" on an earlier line the body is then run as shell commands.
  for (let j = 0; j < r.length; j++) {
    const a = r[j];
    if ((a === '-F' || a === '--file') && r[j + 1] === '-') { j++; continue; }
    if (COMMIT_STDIN_OK.has(a) || /^--(?:author|date|cleanup)=/.test(a)) continue;
    return false;
  }
  return r.some((a, j) => a === '-F-' || a === '--file=-' || ((a === '-F' || a === '--file') && r[j + 1] === '-'));
}
const COMMIT_STDIN_OK = new Set(['-F-', '--file=-', '-a', '--all', '--allow-empty', '--amend', '--no-edit', '--no-verify', '-n', '-s', '--signoff', '-q', '--quiet']);

// The line with the bodies of top-level here-documents fed to a data command taken out. Returns { text, segs } or null.
function heredocBodiesOut(cmd) {
  if (!cmd.includes('<<') || SPLIT_LT.test(cmd)) return null; // 0.2.17 (#69): "<\" + line break + "<" is not read here
  let out = '';
  let copied = 0; // cmd[copied..] is not yet in out
  let cmdStart = 0;
  let pending = [];
  let found = false;
  const segs = [];
  try {
    for (let k = 0; k < cmd.length; k++) {
      const c = cmd[k];
      if (c === '\\') { k++; continue; }
      if (c === "'" && cmd[k - 1] === '$') { const e = decodeAnsiC(cmd, k).end; if (e >= cmd.length) return null; k = e; continue; }
      if (c === "'") { const e = cmd.indexOf("'", k + 1); if (e < 0) return null; k = e; continue; }
      if (c === '"') {
        for (k++; k < cmd.length && cmd[k] !== '"'; k++) {
          if (cmd[k] === '\\') k++;
          else if (cmd[k] === '$' && cmd[k + 1] === '(') { const e = findClose(cmd, k + 2); if (e < 0 || cmd.slice(k, e).includes('<<')) return null; k = e; }
          else if (cmd[k] === '`') { const s = k; k++; while (k < cmd.length && cmd[k] !== '`') k += cmd[k] === '\\' ? 2 : 1; if (k >= cmd.length || cmd.slice(s, k).includes('<<')) return null; }
          else if (cmd[k] === '$' && funsubAt(cmd, k)) return null; // 0.2.17 (#69, review 10)
        }
        if (k >= cmd.length) return null;
        continue;
      }
      if (c === '$' && funsubAt(cmd, k)) return null; // 0.2.17 (#69, review 10): "${ cmd; }" is not read
      if (c === '$' && cmd[k + 1] === '$') { k++; continue; }
      // 0.2.17 (#69, review 10): a here-document in "$(" (or in a "$(" in "${") is not read here: this reading does not look
      // into its body, and the line read again would read an "it's" there as an open quote (what the body runs after it
      // was let through when the here-document reading had stopped the line for another reason): give up
      if (c === '$' && cmd[k + 1] === '(') { const e = findClose(cmd, k + 2); if (e < 0 || cmd.slice(k, e).includes('<<')) return null; k = e; continue; }
      if (c === '$' && cmd[k + 1] === '{') { const e = paramEnd(cmd, k); if (e < 0 || cmd.slice(k, e).includes('<<')) return null; k = e; continue; }
      // 0.2.16 (#68): a here-document in backquotes is not read here (its body may swallow the reading of the text): give up
      if (c === '`') { const s = k; k++; while (k < cmd.length && cmd[k] !== '`') k += cmd[k] === '\\' ? 2 : 1; if (k >= cmd.length || cmd.slice(s, k).includes('<<')) return null; continue; }
      if (c === '#' && startsWord(cmd, k, 0)) { const e = cmd.indexOf('\n', k); if (e < 0) break; k = e - 1; continue; }
      // groups, subshells and process substitutions ("bash <(cat <<'EOF'") are not read here: give up
      if (c === '(' || c === ')' || c === '{' || c === '}') return null;
      if (c === '<' && cmd[k + 1] === '<' && cmd[k + 2] === '<') { k += 2; continue; }
      if (c === '<' && cmd[k + 1] === '<') {
        const m = heredocOp(cmd, k, 4096);
        if (!m) return null;
        if (!PLAIN_OP.test(m.raw)) return null;
        // #66 review 5: only "<<-" takes the tabs off the end line ("<<EOF" + a line "\tEOF" goes on with the body)
        pending.push({ delim: m.delim, quoted: m.quoted, dash: cmd[k + 2] === '-' });
        k += m.len - 1;
        continue;
      }
      if (c === '|' || c === '&' || c === ';') {
        if (pending.length) return null; // "cat <<'EOF' | sh", "cat <<'EOF' && x": the rest of the line is not read here
        cmdStart = k + 1;
        continue;
      }
      if (c === '\n') {
        // the command that gets the bodies: every word of this simple command (a "|", ";" or "&" after an operator gave up above)
        const sink = pending.length ? heredocSink(cmd.slice(cmdStart, k)) : '';
        cmdStart = k + 1;
        if (!pending.length) continue;
        let e = k; // the line break before the next body line
        for (const h of pending) {
          const bodyStart = e + 1;
          for (;;) {
            const next = cmd.indexOf('\n', e + 1);
            const line = cmd.slice(e + 1, next < 0 ? cmd.length : next);
            const bare = (h.dash ? line.replace(/^\t+/, '') : line).replace(/\r$/, '');
            if (bare === h.delim) {
              // 0.2.17 (#69): bash may end the body at another line ("\" + line break joined): give up
              if (!h.quoted && joinedEndDiffers(cmd, bodyStart, e + 1, h.delim, h.dash)) return null;
              const body = cmd.slice(bodyStart, e + 1);
              // "<<EOF" still runs $(...) and `...` in the body. 0.2.17 (#69, review 9): taken out the way bash finds
              // them (a quote in the body is a plain character) and each read alone, strictly (bodyRuns, readRun); for
              // every unquoted body, not only the ones taken out of the line. One that cannot be read gives up (throws).
              if (!h.quoted) for (const r of bodyRuns(body)) segs.push(...readRun(r));
              if (sink) {
                found = true;
                out += cmd.slice(copied, bodyStart);
                copied = next < 0 ? cmd.length : next + 1;
                if (Object.prototype.hasOwnProperty.call(HEREDOC_CODE_FLAG, sink)) segs.push({ name: sink, args: [HEREDOC_CODE_FLAG[sink], body] });
              }
              e = next < 0 ? cmd.length : next;
              break;
            }
            if (next < 0) return null; // no end line
            e = next;
          }
        }
        pending = [];
        k = e - 1 >= k ? e - 1 : k; // go on from the line break after the last end line
        continue;
      }
    }
  } catch {
    return null;
  }
  if (!found || pending.length) return null;
  out += cmd.slice(copied);
  return { text: out, segs };
}

// 0.2.17 (#69, review 9 HIGH): bash expands the body of a here-document whose word is not quoted the way it expands text
// in double quotes: $(...), `...` and the $(...) in ${...} run, and a quote there is a plain character. The readings
// here took "it's" or "$'" in such a body as an open quote and read the $(rm -rf src) after it as quoted text (every
// version up to 0.2.16). The text each one runs, found with every quote of the body taken as a plain character (the
// quotes inside $(...) are read: findClose). "\" + line break is taken out first (bash joins the lines of such a body);
// "\" + another character is skipped ("\$(" is text). Throws when a "$(" or "`" is not closed (the line is stopped: no
// guess where bash ends it). Only $( and ` are looked for: "${x:-$(...)}" and "$((...))" hold a "$(" too, so ${ is not
// read for its end (a ${ that bash reads with quotes inside can only hide a "$(" from bash, not from this search).
const UNCLOSED_IN_BODY = 'hadome: a "$(" or "`" in a here-document body is not closed';
// 0.2.17 (#69, review 10): a "${ cmd; }" in the body throws FUNSUB (funsubAt).
function bodyRuns(body, level = 0) {
  const s = body.replace(/\\(\\|\r?\n)/g, (m, x) => (x === '\\' ? m : ''));
  const runs = [];
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '\\') { k++; continue; }
    if (c === '$') noFunsub(s, k);
    if (c === '$' && s[k + 1] === '(') {
      const e = findClose(s, k + 2, level + 1);
      if (e < 0) throw new Error(UNCLOSED_IN_BODY);
      runs.push(s.slice(k + 2, e));
      k = e;
    } else if (c === '`') {
      let e = k + 1;
      while (e < s.length && s[e] !== '`') e += s[e] === '\\' ? 2 : 1;
      if (e >= s.length) throw new Error(UNCLOSED_IN_BODY);
      runs.push(s.slice(k + 1, e).replace(/\\([\\`$])/g, '$1'));
      k = e;
    }
  }
  return runs;
}
// A text that bash runs from a here-document body (bodyRuns), read strictly: the first reading and the split reading
// (its own here-documents), throwing when either cannot read it. Nested past MAX_SUBST_DEPTH here-documents in bodies:
// not read (throws), so a long nest does not read the same text again at every level.
let runDepth = 0;
function readRun(text) {
  if (runDepth >= MAX_SUBST_DEPTH) throw new Error('hadome: command substitutions nested too deep');
  runDepth++;
  try {
    return [...segments(text), ...(readSplit('Bash', text) || [])];
  } finally {
    runDepth--;
  }
}

const NO_WORD = /^<<-?[ \t]*(?:[\s;&|()<>]|$)/;
// true when heredocOp reads the end word the way bash does: no $(, ${, $[ or backquote outside single quotes (bash reads
// those as units, blanks and quotes inside included, which heredocOp follows only for the plain cases).
function endWordSure(raw) {
  let dq = false;
  for (let k = 0; k < raw.length; k++) {
    const c = raw[k];
    if (c === '\\') { k++; continue; }
    if (c === '"') { dq = !dq; continue; }
    if (c === '`' || (c === '$' && /[({[]/.test(raw[k + 1] || ''))) return false;
    if (dq) continue;
    if (c === '$' && raw[k + 1] === "'") { k = decodeAnsiC(raw, k + 1).end; continue; }
    if (c === "'") { const e = raw.indexOf("'", k + 1); if (e < 0) return false; k = e; continue; }
  }
  return !dq;
}

// 0.2.15 (#66): the line with every here-document body taken out, and the bodies. A body may hold any character, so an
// open quote there ("it's", say "hi) made the first reading swallow the commands after the end line ("EOF\nrm -rf src").
// Bodies in $(...) are taken out too. A body of "$(cat <<'EOF' ... EOF)" in double quotes is left out of bodies, the way
// tokenizePosix leaves it out (withoutCatHeredocs). Returns { text, bodies } or null: no here-document, a body without its
// end line with nothing after the operator's line (for a plain word), a quote that is not closed outside the bodies, or an operator with no word (the first
// reading stays), each only before any body was read apart. Throws (the line is read again, then stopped) for an end
// word that may be read differently from bash when lines follow (#66 review 2), and for any of the null cases after a body
// was read apart (#66 review 5). An unclosed "${" outside the bodies is left in the text, so reading the text stops
// the line. 0.2.16 (#68): after = true when anything (not blank) follows cmd in the line it was taken from ("$(" a level
// up): the null cases are stopped then too, as for a body without its end line with lines after.
const NONBLANK = /\S/g;
function heredocSplit(cmd, level = 0, after = false) {
  // 0.2.17 (#69, review 7): "<\" + line break + "<EOF" (bash joins it into "<<") with a line after it is stopped
  const lt = SPLIT_LT.exec(cmd);
  if (lt && (after || cmd.indexOf('\n', lt.index + lt[0].length) >= 0)) throw new Error(UNREAD_WORD);
  if (!cmd.includes('<<')) return null;
  // true when anything (not blank) is at or after cmd[i], here or after cmd in the line
  const more = (i) => {
    if (after) return true;
    NONBLANK.lastIndex = i;
    return NONBLANK.test(cmd);
  };
  if (level > MAX_SUBST_DEPTH) throw new Error('hadome: command substitutions nested too deep');
  let out = '';
  let copied = 0; // cmd[copied..] is not yet in out
  let pending = [];
  let found = false;
  const bodies = [];
  const runs = []; // 0.2.17 (#69, review 9): what bash runs from unquoted bodies (bodyRuns), read strictly by readSplit
  let nl = -2; // the next line break at or after the operator being read (-1: none)
  // $(...) at cmd[k]: the index of its ")", or -1. Its bodies are taken out of the text as well.
  const sub = (k, inQuote) => {
    const e = findClose(cmd, k + 2, level + 1);
    // #66 review 2: findClose reads a here-document in "$(" with heredocOp too, so an end word read differently from bash
    // can leave the "$(" unclosed here while bash closes it ("echo $(cat <<E$[a b] ... )" + line break + "rm -rf src")
    // 0.2.16 (#68): any "<<" after the "$(" (not only a word read differently): findClose also gives up on a "<<" of
    // "$[ 1 <<2 ]" taken as a here-document without its end line, and on one in backquotes (": $(: `cat <<EOF" "it's" "`)")
    if (e < 0 && cmd.includes('<<', k + 2)) throw new Error(UNREAD_WORD);
    if (e < 0) return -1;
    const inner = cmd.slice(k + 2, e);
    const h = heredocSplit(inner, level + 1, more(e + 1));
    if (!h) return e;
    found = true;
    runs.push(...h.runs);
    out += cmd.slice(copied, k + 2) + h.text;
    copied = e;
    const w = inQuote ? withoutCatHeredocs(inner) : null;
    if (w && w.text !== inner) bodies.push(...h.bodies.slice(1), ...w.extra);
    else bodies.push(...h.bodies);
    return e;
  };
  // `...` at cmd[k]: the index of its closing "`", or -1. 0.2.16 (#68): a body in backquotes is not read apart here (bash
  // reads the inside again with its own backslash rules, so "$(" is not followed for it). A "<<" in backquotes with anything
  // after them (here or after the "$(" a level up) is stopped: the first reading may be swallowed by
  // an open quote in that body (": `cat <<EOF" "it's" "EOF" "`" "rm -rf src"). Nothing after: the first reading stays.
  // In double quotes, "after" is counted from the closing '"' (tickInQuote, checked there).
  let tickInQuote = false;
  const backtick = (k, inQuote) => {
    const start = k;
    k++;
    while (k < cmd.length && cmd[k] !== '`') k += cmd[k] === '\\' ? 2 : 1;
    if (k >= cmd.length) return -1;
    if (cmd.slice(start + 1, k).includes('<<')) {
      if (inQuote) tickInQuote = true;
      else if (more(k + 1)) throw new Error(UNREAD_WORD);
      // 0.2.17 (#69, review 9): nothing after them (the first reading stays), but what an unquoted body in them runs
      // ("x=`cat <<EOF" "it's" "$(rm -rf src)" "EOF" "`") is read too. The inside is read with the backslashes bash
      // takes off in backquotes (\\ \` \$) taken off; the line around it is read as before.
      const h = heredocSplit(cmd.slice(start + 1, k).replace(/\\([\\`$])/g, '$1'), level + 1, true);
      if (h) runs.push(...h.runs);
    }
    return k;
  };
  // #66 review 5: what cannot be read (an open quote, "$(" or "`", "<<" with no word) after a body was read apart is
  // stopped: bash runs the lines before it, and the first reading may have been swallowed by an open quote in that body
  // ("cat <<EOF" "it's" "EOF" "rm -rf src" "'"). Before any body, the first reading stays.
  // 0.2.16 (#68): in "$(" with anything after it too: findClose may have ended the "$(" where bash does not (backquotes)
  const giveUp = () => {
    if (found || bodies.length || after) throw new Error(UNREAD_WORD);
    return null;
  };
  for (let k = 0; k < cmd.length; k++) {
    const c = cmd[k];
    if (c === '\\') { k++; continue; }
    if (c === "'" && cmd[k - 1] === '$') { const e = decodeAnsiC(cmd, k).end; if (e >= cmd.length) return giveUp(); k = e; continue; }
    if (c === "'") { const e = cmd.indexOf("'", k + 1); if (e < 0) return giveUp(); k = e; continue; }
    if (c === '"') {
      for (k++; k < cmd.length && cmd[k] !== '"'; k++) {
        if (cmd[k] === '\\') k++;
        else if (cmd[k] === '$' && cmd[k + 1] === '(') { const e = sub(k, true); if (e < 0) return giveUp(); k = e; }
        else if (cmd[k] === '`') { const e = backtick(k, true); if (e < 0) return giveUp(); k = e; }
        else if (cmd[k] === '$') noFunsub(cmd, k); // 0.2.17 (#69, review 10)
      }
      if (k >= cmd.length) return giveUp();
      if (tickInQuote && more(k + 1)) throw new Error(UNREAD_WORD);
      tickInQuote = false;
      continue;
    }
    if (c === '$') noFunsub(cmd, k); // 0.2.17 (#69, review 10): "${ cmd; }"
    if (c === '$' && cmd[k + 1] === '$') { k++; continue; }
    if (c === '$' && cmd[k + 1] === '(') { const e = sub(k, false); if (e < 0) return giveUp(); k = e; continue; }
    if (c === '$' && cmd[k + 1] === '{') {
      // 0.2.17 (#69, review 9): what an unquoted body in "${x:-$(cat <<EOF ...)}" runs is read too (only that: the line
      // around it is read as before)
      const inners = [];
      const e = paramEnd(cmd, k, level, inners);
      if (e >= 0) {
        for (const t of inners) {
          const h = t.includes('<<') ? heredocSplit(t, level + 1, more(e + 1)) : null;
          if (h) runs.push(...h.runs);
        }
        k = e;
      }
      continue;
    }
    if (c === '`') { const e = backtick(k); if (e < 0) return giveUp(); k = e; continue; }
    if (c === '#' && startsWord(cmd, k, 0)) { const e = cmd.indexOf('\n', k); if (e < 0) break; k = e - 1; continue; }
    if (c === '<' && cmd[k + 1] === '<' && cmd[k + 2] === '<') { k += 2; continue; }
    if (c === '<' && cmd[k + 1] === '<') {
      const m = heredocOp(cmd, k, 4096);
      // #66 review 2: an end word this cannot read the way bash does is stopped (thrown) when a line follows, instead of
      // one bash reading added for each shape ("<<E$[a b]", "<<E${x:-$(echo })}", a quote over a line break ...).
      // With no word ("<<" + line break: bash does not run it) or no later line, nothing is added.
      // #66 review 4: "<<" in arithmetic ("((x<<=1))", "$[1<<$n]") is not told apart from a here-document any more (the
      // arithmetic search missed a ")" of "case" in "$(...)" and let a real here-document through). It is read as one,
      // so a line of it with lines after is stopped like any other word read differently from bash.
      if (nl !== -1 && nl < k) nl = cmd.indexOf('\n', k); // kept, so a line of many "<<" is not searched to its end each time
      const later = nl >= 0;
      const plain = !!m && PLAIN_OP.test(m.raw) && endWordSure(m.raw);
      if (later && (m ? !plain : !NO_WORD.test(cmd.slice(k, k + 64)))) {
        if (!m || !endWordSure(m.raw)) throw new Error(UNREAD_WORD);
      }
      if (!m) return giveUp();
      // #66 review 5: only "<<-" takes the tabs off the end line ("<<EOF" + a line "\tEOF" goes on with the body)
      pending.push({ delim: m.delim, plain, dash: cmd[k + 2] === '-', quoted: m.quoted });
      k += m.len - 1;
      continue;
    }
    if (c === '\n' && pending.length) {
      let e = k; // the line break before the next body line
      for (const { delim, plain, dash, quoted } of pending) {
        const bodyStart = e + 1;
        for (;;) {
          const next = cmd.indexOf('\n', e + 1);
          const line = cmd.slice(e + 1, next < 0 ? cmd.length : next);
          if ((dash ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === delim) {
            // 0.2.17 (#69, review 7): bash joins "\" + line break in an unquoted body before it compares with the word
            // ("EO\" + line break + "F" ends it, "x\" + line break + "EOF" does not): a body that ends elsewhere that way
            // is stopped (the line after the end bash finds may be swallowed by an open quote in the body read here)
            if (!quoted && joinedEndDiffers(cmd, bodyStart, e + 1, delim, dash)) throw new Error(UNREAD_WORD);
            bodies.push(cmd.slice(bodyStart, e + 1));
            // 0.2.17 (#69, review 9 HIGH): bash runs $(...) and `...` in an unquoted body, a quote there being text
            if (!quoted) runs.push(...bodyRuns(cmd.slice(bodyStart, e + 1), level));
            out += cmd.slice(copied, bodyStart);
            copied = next < 0 ? cmd.length : next + 1;
            found = true;
            e = next < 0 ? cmd.length : next;
            break;
          }
          // no end line: bash reads the rest as the body. Reading the word differently from bash (a word that is not a
          // plain one, or "<<1" of "((x<<1)) <<EOF" taken as a here-document) is more likely than a missing end line:
          // stopped when anything follows the operator's line (#66 review 4: a plain word too). Nothing after: the first
          // reading stays. #66 review 5: after a body read apart (found), nothing after is stopped too (blanks, "\r"): the
          // first reading may have been swallowed by an open quote in that body ("cat <<EOF" "it's" "EOF" "rm -rf src <<X").
          if (next < 0) {
            if (!plain || found || bodies.length || /\S/.test(cmd.slice(k + 1))) throw new Error(UNREAD_WORD);
            return null;
          }
          e = next;
        }
      }
      pending = [];
      k = e - 1 >= k ? e - 1 : k;
      continue;
    }
  }
  // #66 review 5: an operator with no line break after it, after a body read apart ("... EOF\nrm -rf src; cat <<X"):
  // stopped, as above (bash runs the line; the first reading may have been swallowed by an open quote in that body)
  // 0.2.16 (#68): in "$(" with anything after it, an operator without its body there may mean findClose ended the "$("
  // where bash does not ("$(true; (( ( $(case a in a) ;; esac) <<EOF )) )" + body lines + ")"): stopped too
  if (pending.length && (found || bodies.length || after)) throw new Error(UNREAD_WORD);
  // 0.2.17 (#69, review 9): runs found in backquotes or "${" without a body taken out are returned too
  if ((!found && !runs.length) || pending.length) return null;
  out += cmd.slice(copied);
  return { text: out, bodies, runs };
}

// 0.2.15 (#66): PowerShell here-strings. "@'" or '@"' at the end of a line starts one; a line that starts with "'@" / '"@'
// ends it (lenient: after spaces too). Each here-string is replaced by an empty string ('' / "") and its body returned.
// Quotes and comments around it are not read: a wrong guess only moves text from the line into a body, and the bodies are
// read too (on top of the first reading). null: none, or one without its end line.
function psHereSplit(cmd, lenient) {
  const start = /@(['"])[ \t]*\r?\n/g;
  let out = '';
  let pos = 0;
  const bodies = [];
  // searched in place from the body start (not in a copy of the rest of the line, which grew with the square of the length)
  const ends = { "'": new RegExp('^' + (lenient ? '[ \\t]*' : '') + "'@", 'gm'), '"': new RegExp('^' + (lenient ? '[ \\t]*' : '') + '"@', 'gm') };
  for (let m = start.exec(cmd); m; m = start.exec(cmd)) {
    const q = m[1];
    const bodyStart = m.index + m[0].length;
    const endRe = ends[q];
    endRe.lastIndex = bodyStart; // just after a line break, so "^" can match here
    // the end line may be the first line of the body (an empty here-string)
    const e = endRe.exec(cmd);
    if (!e) return null;
    out += cmd.slice(pos, m.index) + q + q;
    bodies.push(cmd.slice(bodyStart, e.index));
    pos = e.index + e[0].length;
    start.lastIndex = pos;
  }
  if (!bodies.length) return null;
  out += cmd.slice(pos);
  return { text: out, bodies };
}

// 0.2.15 (#66): more segments for a Bash line with here-documents: the line without the bodies and each body, read apart.
// Added to the first reading (never in place of it), so a rule can only hit more. null: nothing to add. Throws when the
// line without the bodies cannot be read ("EOF\necho ${": the caller reads again as for the whole line). A body that cannot
// be read alone adds nothing: the first reading already read it as part of the line (and found it readable).
// PowerShell here-strings (@' ... '@, @" ... "@) are split the same way (psHereSplit).
function readSplit(tool, cmd) {
  let parts = [];
  if (tool === 'Bash' && (cmd.includes('<<') || SPLIT_LT.test(cmd))) {
    const h = heredocSplit(cmd);
    if (h) parts.push(h);
  } else if (tool === 'PowerShell' && /@['"]/.test(cmd)) {
    // the end line is read both ways (at the very start of a line, and after spaces), and both readings are added
    for (const lenient of [false, true]) {
      const h = psHereSplit(cmd, lenient);
      if (h) parts.push(h);
    }
  }
  if (!parts.length) return null;
  const segs = [];
  for (const h of parts) segs.push(...segments(h.text));
  // 0.2.17 (#69, review 9): what bash runs from an unquoted body is read strictly (one that cannot be read throws)
  for (const r of parts.flatMap((h) => h.runs || [])) segs.push(...readRun(r));
  for (const b of parts.flatMap((h) => h.bodies)) {
    try {
      segs.push(...segments(b));
    } catch {
      // see above
    }
  }
  return segs;
}

// PowerShell: "`$" is a plain dollar (outside single quotes, where ` is not an escape). Only "`${" is changed, to "`_{",
// so "$(" and every other part is read as before.
function psEscapedDollarOut(cmd) {
  let out = '';
  let single = false;
  for (let k = 0; k < cmd.length; k++) {
    const c = cmd[k];
    if (c === "'") single = !single;
    else if (!single && c === '`' && k + 1 < cmd.length) {
      out += c + (cmd[k + 1] === '$' && cmd[k + 2] === '{' ? '_' : cmd[k + 1]);
      k++;
      continue;
    }
    out += c;
  }
  return out === cmd ? null : out;
}

function readAgain(tool, cmd) {
  try {
    if (tool === 'Bash') {
      const h = heredocBodiesOut(cmd);
      return h ? [...segments(h.text), ...h.segs] : null;
    }
    // "<<" is not PowerShell (a here-document is a bash line sent to the wrong tool): kept stopped as before
    if (tool === 'PowerShell' && !cmd.includes('<<')) {
      const t = psEscapedDollarOut(cmd);
      return t ? segments(t) : null;
    }
  } catch {
    // still unreadable
  }
  return null;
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
  readAgain,
  readSplit,
  isFunsubError,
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
