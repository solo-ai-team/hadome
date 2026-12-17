#!/usr/bin/env node
'use strict';
// PreToolUse hook: stop risky operations before they run and say why, in Japanese or English.
// Reads the hook input (JSON) from stdin. Writes a decision (JSON) to stdout. Sends nothing anywhere.

const fs = require('fs');
const path = require('path');
const { readStdinJson, projectDir, appendEvent, segments, readAgain, readSplit, isFunsubError, pickLang, DATA_DIR_NAME } = require('./lib');
const { RULES } = require('./rules');

const ALLOW_FILE = 'allow.json';

function loadAllow(project) {
  const file = path.join(project, DATA_DIR_NAME, ALLOW_FILE);
  // mode: null = no "mode" written, so each rule's own default applies (rule.decision, else deny).
  if (!fs.existsSync(file)) return { off: [], commands: [], mode: null, broken: false, lang: pickLang() };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return {
      off: Array.isArray(j.off) ? j.off.map(String) : [],
      commands: Array.isArray(j.commands) ? j.commands.map(String).filter((s) => s.trim()) : [],
      mode: j.mode === 'ask' || j.mode === 'deny' ? j.mode : null,
      broken: false,
      lang: pickLang(j.lang),
    };
  } catch {
    // A broken allow file must not switch the guard off. Keep guarding and say so.
    return { off: [], commands: [], mode: null, broken: true, lang: pickLang() };
  }
}

const MSG = {
  ja: {
    allowEdit: '[hadome] 止める仕組みの許可リスト（.hadome/allow.json）を書き換えようとしています。あなたが決めた変更かを確かめてから許可してください。',
    broken: `（${DATA_DIR_NAME}/${ALLOW_FILE} が JSON として読めないため、許可リストは使っていません）`,
    // 0.2.17 (#69): the heredoc cases named too (they are most of the lines stopped here since 0.2.15)
    unreadable:
      '[hadome] 止めました：命令を bash と同じに読み切れません（$( などの入れ子が深すぎる・閉じていない ${・bash 5.3 で中身が命令として動く ${ 命令; }・bash と読みが分かれうる heredoc〔バッククォートの中の <<、算術の << の後ろに行がある、行継続の \\ で分けた << や終わりの行〕のどれかです）\n' +
      '理由：中身を確かめられない命令は、通さずに止めます。\n' +
      'AI へ：この命令は実行せず、書き直してください（例：バッククォートは $(...) に、\\ で続けた行は 1 行に、heredoc の後ろの命令は別の呼び出しに分ける）。または、何をしたいかを利用者に日本語で説明して判断を仰いでください。\n' +
      '利用者へ：必要な操作なら、あなた自身がターミナルで実行してください。',
    how: (id, command) => {
      const c = copyable(command);
      return (
        '必要な操作なら、あなた自身がターミナルで実行してください。' +
        (c
          ? `この命令だけを次から通すなら、${DATA_DIR_NAME}/${ALLOW_FILE} の "commands" に足します（例：{ "commands": [${c}] }）。` +
            `この種類の操作をすべて止めないなら "off" に "${id}" を足します（例：{ "off": ["${id}"] }）。`
          : `次から止めないなら、${DATA_DIR_NAME}/${ALLOW_FILE} の "off" に "${id}" を足します（例：{ "off": ["${id}"] }）。`)
      );
    },
    reason: (title, why, how, note) =>
      `[hadome] 止めました：${title}\n` +
      `理由：${why}\n` +
      `AI へ：この操作は実行せず、何をしようとしたか・なぜ必要かを利用者に日本語で説明し、判断を仰いでください。別の書き方で同じ操作をしないでください。\n` +
      `利用者へ：${how}${note}`,
    // "ask": Claude Code shows this to the person in the permission prompt (and to the AI only when no one can answer, as in -p).
    howAsk: (id, command) => {
      const c = copyable(command);
      return (
        'よければ、この確認で許可してください。' +
        (c
          ? `この命令だけを次から確かめずに通すなら、${DATA_DIR_NAME}/${ALLOW_FILE} の "commands" に足します（例：{ "commands": [${c}] }）。` +
            `この種類の操作をすべて確かめないなら "off" に "${id}" を足します（例：{ "off": ["${id}"] }）。`
          : `次から確かめないなら、${DATA_DIR_NAME}/${ALLOW_FILE} の "off" に "${id}" を足します（例：{ "off": ["${id}"] }）。`)
      );
    },
    ask: (title, why, how, note) =>
      `[hadome] 確認します：${title}\n` +
      `理由：${why}\n` +
      `利用者へ：${how}${note}\n` +
      `（確認に答える人がいないとき）AI へ：許可されなかったときは、別の書き方で同じ操作をせず、利用者に日本語で判断を仰いでください。`,
    unreadableAsk:
      '[hadome] 確認します：命令を bash と同じに読み切れません（$( などの入れ子が深すぎる・閉じていない ${・bash 5.3 で中身が命令として動く ${ 命令; }・bash と読みが分かれうる heredoc〔バッククォートの中の <<、算術の << の後ろに行がある、行継続の \\ で分けた << や終わりの行〕のどれかです）\n' +
      '理由：中身を確かめられない命令です。\n' +
      '利用者へ：中身を確かめてから許可してください。\n' +
      '（確認に答える人がいないとき）AI へ：許可されなかったときは、書き直す（例：バッククォートは $(...) に、\\ で続けた行は 1 行に、heredoc の後ろの命令は別の呼び出しに分ける）か、何をしたいかを利用者に日本語で説明して判断を仰いでください。',
  },
  en: {
    allowEdit: "[hadome] Something is trying to change hadome's allow list (.hadome/allow.json). Allow it only if this is a change you decided on.",
    broken: ` (${DATA_DIR_NAME}/${ALLOW_FILE} is not valid JSON, so the allow list is not being used.)`,
    unreadable:
      '[hadome] Stopped: this command cannot be read the way bash reads it ("$(" or similar nested too deep, a "${" that is never closed, a "${ command; }" whose inside bash 5.3 runs, or a heredoc bash may read differently: "<<" in backquotes, "<<" in arithmetic with lines after it, or a "<<" or an end line split with "\\" + new line)\n' +
      'Why: a command whose content cannot be checked is stopped, not let through.\n' +
      'To the AI: do not run this. Rewrite it (for example: backquotes as $(...), lines joined with "\\" on one line, the commands after a heredoc in a separate call), or explain to the user what you want to do and ask them to decide.\n' +
      'To the user: if you really need this, run it yourself in your terminal.',
    how: (id, command) => {
      const c = copyable(command);
      return (
        'If you really need this, run it yourself in your terminal. ' +
        (c
          ? `To let only this command through next time, add it to "commands" in ${DATA_DIR_NAME}/${ALLOW_FILE} (example: { "commands": [${c}] }). ` +
            `To stop nothing of this kind, add "${id}" to "off" (example: { "off": ["${id}"] }).`
          : `To stop it no more, add "${id}" to "off" in ${DATA_DIR_NAME}/${ALLOW_FILE} (example: { "off": ["${id}"] }).`)
      );
    },
    reason: (title, why, how, note) =>
      `[hadome] Stopped: ${title}\n` +
      `Why: ${why}\n` +
      `To the AI: do not run this. Explain to the user what you were trying to do and why it is needed, then ask them to decide. Do not try the same operation written another way.\n` +
      `To the user: ${how}${note}`,
    howAsk: (id, command) => {
      const c = copyable(command);
      return (
        'If this is fine, allow it at this prompt. ' +
        (c
          ? `To let only this command through without asking next time, add it to "commands" in ${DATA_DIR_NAME}/${ALLOW_FILE} (example: { "commands": [${c}] }). ` +
            `To ask about nothing of this kind, add "${id}" to "off" (example: { "off": ["${id}"] }).`
          : `To ask no more, add "${id}" to "off" in ${DATA_DIR_NAME}/${ALLOW_FILE} (example: { "off": ["${id}"] }).`)
      );
    },
    ask: (title, why, how, note) =>
      `[hadome] Confirm: ${title}\n` +
      `Why: ${why}\n` +
      `To the user: ${how}${note}\n` +
      `(When no one can answer this prompt) To the AI: if this is not allowed, do not try the same operation written another way; ask the user to decide.`,
    unreadableAsk:
      '[hadome] Confirm: this command cannot be read the way bash reads it ("$(" or similar nested too deep, a "${" that is never closed, a "${ command; }" whose inside bash 5.3 runs, or a heredoc bash may read differently: "<<" in backquotes, "<<" in arithmetic with lines after it, or a "<<" or an end line split with "\\" + new line)\n' +
      'Why: its content cannot be checked.\n' +
      'To the user: allow it only after checking what it does.\n' +
      '(When no one can answer this prompt) To the AI: if this is not allowed, rewrite it (for example: backquotes as $(...), lines joined with "\\" on one line, the commands after a heredoc in a separate call), or explain to the user what you want to do and ask them to decide.',
  },
};

// "commands" in allow.json lets a command through only when, with every allowed text taken out,
// nothing left in it would still be stopped by this rule. Before 0.2.8 any command that merely contained
// the text passed whole, so allowing "rm -rf ./tmp-cache" also let "rm -rf ./tmp-cache; rm -rf src" through.
// Only a whole command counts: the allowed text must stand between command boundaries (start or end of the
// line, ; & | ( ), a line break, or a quote). So "rm -rf ./tmp-cache src" or "git push --force origin x:main"
// is not excused by allowing "rm -rf ./tmp-cache" or "git push --force origin x".
const EDGE = '[;&|()\\n\\r]';
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function excused(rule, ctx, allowed) {
  if (!ctx.command) return Boolean(ctx.filePath) && allowed.some((c) => ctx.filePath.includes(c));
  // $(...), `...` and <(...) put their output into the line, where it can join the allowed text
  // (eval "rm -rf x" $(echo src) runs "rm -rf x src"), so a line with one never uses the allow list.
  // 0.2.10: the same for a line joined with "\<newline>" and for $'...' (its text is decoded before it runs).
  if (/\$\(|`|[<>]\(|\\\r?\n|\$'/.test(ctx.command)) return false;
  let rest = ctx.command;
  for (const raw of allowed) {
    const c = raw.trim();
    if (!c) continue;
    const e = escapeRegExp(c);
    // a whole command between boundaries: "rm -rf x", "a && rm -rf x; b"
    rest = rest.replace(new RegExp('(^\\s*|' + EDGE + '\\s*)' + e + '(?=\\s*(?:$|' + EDGE + '))', 'g'), (m, pre) => pre + ' true ');
    // or the whole text inside one pair of quotes: bash -c "rm -rf x"
    // (the quoted word must stand alone: "rm -rf x"' src' runs "rm -rf x src", so nothing may touch the quotes)
    rest = rest.replace(
      new RegExp('(^|[\\s;&|()])(["\'`])\\s*' + e + '\\s*\\2(?=$|[\\s;&|()])', 'g'),
      (m, pre, q) => pre + q + ALLOWED_MARK + q
    );
  }
  if (rest === ctx.command) return false;
  try {
    const segs = segments(rest);
    if (!quotedStandsAlone(segs)) return false;
    return !rule.check({ ...ctx, command: rest, segs });
  } catch {
    return false; // when unsure, keep stopping
  }
}

// 0.2.9: a quoted allowed command is let through only when it is run on its own. Commands that join their words into one
// command line (eval, iex, "echo ... | sh", ssh, pwsh -Command, cmd /c) would run "rm -rf x" plus whatever is next to it:
// with "rm -rf dist" allowed, `eval "rm -rf dist" src` runs "rm -rf dist src" and `eval xargs "rm -rf dist"` runs xargs.
// So the quoted text (replaced by ALLOWED_MARK) must come out as a command with nothing after it, and may stand inside
// another command only as the last word of a string runner (bash -c "…", echo "…" | sh, iex ("…"), ssh host "…").
const ALLOWED_MARK = 'hadome-allowed-command';
const STRING_SOURCES = new Set(['echo', 'printf', 'write-output', 'write', 'iex', 'invoke-expression', 'ssh']);
const JOINING_SHELLS = new Set(['pwsh', 'powershell', 'cmd']);
const COMMAND_FLAG = /^(-[A-Za-z]*c|--command|-command|\/[ck])$/i;
function quotedStandsAlone(segs) {
  for (const { name, args } of segs) {
    if (name === ALLOWED_MARK) {
      if (args.length) return false; // "rm -rf dist src"
      continue;
    }
    const k = args.indexOf(ALLOWED_MARK);
    if (k < 0) continue;
    if (args.indexOf(ALLOWED_MARK, k + 1) >= 0) return false;
    const last = k === args.length - 1;
    if (k > 0 && COMMAND_FLAG.test(args[k - 1])) {
      if (JOINING_SHELLS.has(name) && !last) return false; // pwsh -Command "…" more
      continue; // bash -c "…" (later words are $0 $1, not part of the command), docker exec c sh -c "…"
    }
    if (k > 0 && args[k - 1] === '<<<' && last) continue; // bash <<< "…"
    if (STRING_SOURCES.has(name) && last) {
      // echo/printf/iex: the text must be their only word ("echo xargs 'rm -rf dist' | sh" runs xargs)
      if (name !== 'ssh' && args.slice(0, k).some((a) => !a.startsWith('-') && !COMMAND_FLAG.test(a))) return false;
      continue; // ssh host "…": the remote command is split again and checked as its own segment
    }
    return false; // xargs "…", find -exec "…" {} +, and anything else
  }
  return true;
}

// The command itself, as a JSON string, when it is short enough to copy into allow.json; otherwise null.
function copyable(command) {
  if (!command || command.length > 100) return null;
  // control characters (line breaks, ESC, ...), the Unicode line/paragraph separators, invisible and direction
  // characters (format characters such as U+200B and U+202E, variation selectors) and spaces other than the plain
  // one: an example that shows them could be read differently on screen than what it lets through, so no example
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u.test(command)) return null;
  // do not repeat a command that seems to carry a secret
  if (/token|secret|password|passwd|bearer|authorization|api[_-]?key/i.test(command)) return null;
  return JSON.stringify(command);
}

function decide(input) {
  const tool = input.tool_name || '';
  const ti = input.tool_input || {};
  const command = typeof ti.command === 'string' ? ti.command : '';
  const filePath = typeof ti.file_path === 'string' ? ti.file_path : '';
  // 0.2.10: a line that cannot be read (for example "$(" nested thousands of times) is stopped, not let through.
  // 0.2.13: so is a line with an unclosed "${" outside quotes (bash does not run it either).
  let segs = [];
  let unreadable = false;
  // 0.2.14 (#64): before stopping, read once more without here-document bodies that are only text (Bash) and with
  // PowerShell's escaped "`${" read as a plain dollar (lib.js readAgain). Still unreadable: stopped as before.
  try {
    segs = command ? segments(command) : [];
  } catch {
    const again = readAgain(tool, command);
    if (again) segs = again;
    else unreadable = true;
  }
  // 0.2.15 (#66): an open quote in a here-document body ("it's") made the reading above swallow the commands after the
  // end line. The line without the bodies and each body are read apart and added (lib.js readSplit); a part that cannot
  // be read is read once more the way an unreadable line is, and stopped when that fails too.
  if (!unreadable && command) {
    try {
      const more = readSplit(tool, command);
      if (more) segs = segs.concat(more);
    } catch (e) {
      // 0.2.17 (#69, review 10): "${ cmd; }" found by the here-document reading (bodies in "$(" too) is not read again:
      // readAgain does not look into the bodies in "$(", so it would let the line through
      const again = isFunsubError(e) ? null : readAgain(tool, command);
      if (again) segs = segs.concat(again);
      else unreadable = true;
    }
  }
  const ctx = {
    tool,
    command,
    segs,
    filePath,
    searchPath: typeof ti.path === 'string' ? ti.path : '',
    searchGlob: typeof ti.glob === 'string' ? ti.glob : '',
  };

  // Changing the allow list always goes to the person, so the AI cannot quietly unblock itself.
  const project = projectDir(input);
  const allow = loadAllow(project);
  const m = MSG[allow.lang] || MSG.ja;

  if (['Write', 'Edit'].includes(tool) && /(^|[\\/])\.hadome[\\/]allow\.json$/i.test(filePath)) {
    return { decision: 'ask', rule: 'allow-edit', reason: m.allowEdit };
  }
  if (unreadable) {
    const decision = allow.mode || 'deny';
    return { decision, rule: 'unreadable', reason: decision === 'ask' ? m.unreadableAsk : m.unreadable };
  }

  // A line can hit more than one rule ("git stash -u; vercel --prod"). A rule that denies wins over one that asks,
  // so the first deny is returned and the first ask is kept until every rule has been checked.
  let firstAsk = null;
  for (const rule of RULES) {
    if (allow.off.includes(rule.id)) continue;
    let hit = false;
    try {
      hit = rule.check(ctx);
    } catch {
      hit = false;
    }
    if (!hit) continue;
    if (allow.commands.length && excused(rule, ctx, allow.commands)) continue;
    const en = allow.lang === 'en';
    // 0.2.12: a "mode" written in allow.json wins (the person said so); without it each rule has its own default.
    const decision = allow.mode || rule.decision || 'deny';
    const ask = decision === 'ask';
    const reason = (ask ? m.ask : m.reason)(
      en ? rule.title_en || rule.title : rule.title,
      en ? rule.why_en || rule.why : rule.why,
      (ask ? m.howAsk : m.how)(rule.id, command),
      allow.broken ? m.broken : ''
    );
    if (!ask) return { decision, rule: rule.id, reason };
    if (!firstAsk) firstAsk = { decision, rule: rule.id, reason };
  }
  return firstAsk;
}

// What the hook writes for one input (null: nothing). Kept apart from main() so the tests can run it in their own process.
function respond(input) {
  const d = decide(input);
  if (!d) return null; // no output: the normal permission flow applies

  try {
    // 0.2.12: an ask is counted apart from a stop ("asked"): the person may still allow it
    appendEvent(projectDir(input), input.session_id, { kind: d.decision === 'ask' ? 'asked' : 'stopped', rule: d.rule, decision: d.decision });
  } catch {
    // logging must never break the guard
  }
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: d.decision,
      permissionDecisionReason: d.reason,
    },
  };
  if (d.decision === 'deny') out.systemMessage = d.reason.split('\n').slice(0, 2).join(' / ');
  return out;
}

function main() {
  const input = readStdinJson();
  if (!input) return 0; // nothing to judge
  const out = respond(input);
  if (out) process.stdout.write(JSON.stringify(out));
  return 0;
}

module.exports = { decide, respond };

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (e) {
    // Fail open on an unexpected bug, but leave a trace on stderr (shown in Claude Code's debug log).
    process.stderr.write('[hadome] guard error: ' + (e && e.message) + '\n');
    process.exitCode = 0;
  }
}
