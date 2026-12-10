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

// Split into simple commands. Each segment: { name, args } where name is the lowercased program name.
function segments(cmd) {
  const segs = [];
  segmentsInto(cmd, segs, 0);
  return segs;
}

function segmentsInto(cmd, segs, depth) {
  const out = [];
  let words = [];
  const flush = () => {
    if (words.length) out.push(words);
    words = [];
  };
  for (const t of tokenize(cmd)) {
    if (typeof t === 'object') flush();
    else words.push(t);
  }
  flush();
  for (const ws of out) addSegment(ws, segs, depth);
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

function addSegment(ws, segs, depth) {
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
      if (depth < 3) segmentsInto(u.str, segs, depth + 1);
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
    if (j < seg.args.length) addSegment(seg.args.slice(j), segs, depth + 1);
  } else if (seg.name === 'find') {
    seg.args.forEach((a, k) => {
      if (!FIND_EXEC.includes(a)) return;
      const inner = [];
      for (const x of seg.args.slice(k + 1)) {
        if (x === ';' || x === '\\;' || x === '+' || x === '{}' || FIND_EXEC.includes(x)) break;
        inner.push(x);
      }
      if (inner.length) addSegment(inner, segs, depth + 1);
    });
  } else {
    const wrapped = innerCommand(seg.name, seg.args);
    if (Array.isArray(wrapped)) {
      if (wrapped.length) addSegment(wrapped, segs, depth + 1);
      return;
    }
    if (wrapped && wrapped.str) {
      segmentsInto(wrapped.str, segs, depth + 1);
      return;
    }
    const inner = shellCommandString(seg.name, seg.args);
    if (inner) segmentsInto(inner, segs, depth + 1);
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
