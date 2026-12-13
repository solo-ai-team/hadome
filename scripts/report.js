#!/usr/bin/env node
'use strict';
// Show the local work log (or the rule list). Reads only <project>/.hadome/ on this computer. Sends nothing.
// Usage: node report.js [--rules] [--all] [--dir <project folder>]

const fs = require('fs');
const path = require('path');
const { readJsonLines, pickLang, DATA_DIR_NAME } = require('./lib');
const { RULES } = require('./rules');

const T = {
  ja: {
    noLog: '作業の記録はまだありません。ファイルの変更かコマンドの実行があった会話から、1 会話 1 行で記録されます（このパソコンの .hadome/worklog.jsonl）。',
    today: (day, n, f, e, c, x, s, a) => `## 今日（${day}）：会話 ${n} 件／変えたファイル 延べ ${f}／編集 ${e} 回／コマンド ${c} 回（うち失敗 ${x}）／止めた ${s} 回／確認した ${a} 回`,
    all: (n) => `## すべての会話（${n} 件）`,
    recent: (k, n) => `## 最近の会話（新しい ${k} 件／全 ${n} 件）`,
    head: '| 日付 | 時間 | 変えたファイル | 編集 | コマンド | うち失敗 | 止めた | 確認した | 会話 |',
    to: '〜',
    where: (p) => `記録の場所：${p}（このパソコンの中だけ。外へは送っていません）`,
    rulesTitle: '## hadome が止める操作',
    rulesHead: '| 名前（id） | 何を止めるか | 状態 |',
    off: '外している',
    on: '止める',
    onAsk: '確認する',
    mode: (mode) =>
      mode === 'ask'
        ? '止め方：ask（allow.json の指定。すべての規則で、その場であなたに確認する）'
        : mode === 'deny'
          ? '止め方：deny（allow.json の指定。すべての規則で、実行せず AI に理由を返す）'
          : '止め方：規則ごとの既定（「止める」＝deny：実行せず AI に理由を返す／「確認する」＝ask：その場であなたに確認する）。allow.json の "mode" で全部をそろえられます',
    commands: (list) => '通す命令（この命令 1 つ分を丸ごと書いた所だけ。同じ行のほかの部分は引き続き確かめます）：' + list.map((c) => '`' + c + '`').join('、'),
    broken: '注意：.hadome/allow.json が JSON として読めません。許可リストは使われていません。',
    howOff: '外したいときは、プロジェクトの .hadome/allow.json に { "off": ["deploy"] } のように書きます（書き換えはいつも確認が出ます）。',
  },
  en: {
    noLog: 'No work log yet. hadome records one line per conversation once files are changed or commands are run (in .hadome/worklog.jsonl on this computer).',
    today: (day, n, f, e, c, x, s, a) => `## Today (${day}): ${n} conversations / ${f} files changed (total) / ${e} edits / ${c} commands (${x} failed) / ${s} stopped / ${a} asked`,
    all: (n) => `## All conversations (${n})`,
    recent: (k, n) => `## Recent conversations (newest ${k} of ${n})`,
    head: '| Date | Time | Files changed | Edits | Commands | Failed | Stopped | Asked | Conversation |',
    to: '-',
    where: (p) => `Log location: ${p} (on this computer only; nothing is sent anywhere)`,
    rulesTitle: '## Operations hadome stops',
    rulesHead: '| Name (id) | What it stops | Status |',
    off: 'turned off',
    on: 'stopping',
    onAsk: 'asking',
    mode: (mode) =>
      mode === 'ask'
        ? 'Mode: ask (set in allow.json; every rule asks you on the spot)'
        : mode === 'deny'
          ? 'Mode: deny (set in allow.json; for every rule, does not run it and tells the AI why)'
          : 'Mode: each rule\'s default ("stopping" = deny: does not run it, tells the AI why / "asking" = ask: asks you on the spot). Set "mode" in allow.json to make them all the same',
    commands: (list) => 'Commands let through (only where this whole command is written; the rest of the line is still checked): ' + list.map((c) => '`' + c + '`').join(', '),
    broken: 'Warning: .hadome/allow.json is not valid JSON. The allow list is not being used.',
    howOff: 'To turn one off, write something like { "off": ["deploy"] } in .hadome/allow.json in your project (changing that file always asks you first).',
  },
};

function findProject(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, DATA_DIR_NAME))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function readAllow(project) {
  const file = project ? path.join(project, DATA_DIR_NAME, 'allow.json') : null;
  if (!file || !fs.existsSync(file)) return { allow: null, broken: false };
  try {
    return { allow: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')), broken: false };
  } catch {
    return { allow: null, broken: true };
  }
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function showLog(project, all, t) {
  const rows = project ? readJsonLines(path.join(project, DATA_DIR_NAME, 'worklog.jsonl')) : [];
  if (!rows.length) {
    console.log(t.noLog);
    return;
  }
  const d = new Date();
  const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const shown = all ? rows : rows.slice(-20);
  const td = rows.filter((r) => r.date === today);
  const sum = (k) => td.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  console.log(t.today(today, td.length, sum('files_changed'), sum('edits'), sum('commands'), sum('failed'), sum('stopped'), sum('asked')));
  console.log('');
  console.log(all ? t.all(rows.length) : t.recent(shown.length, rows.length));
  console.log('');
  console.log(t.head);
  console.log('|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const r of shown) {
    console.log(`| ${r.date} | ${r.start}${t.to}${r.end} | ${r.files_changed} | ${r.edits} | ${r.commands} | ${r.failed === undefined ? '-' : r.failed} | ${r.stopped} | ${r.asked === undefined ? '-' : r.asked} | ${r.session} |`);
  }
  console.log('');
  console.log(t.where(path.join(project, DATA_DIR_NAME, 'worklog.jsonl')));
}

function showRules(allow, broken, t, lang) {
  const off = new Set((allow && Array.isArray(allow.off) && allow.off) || []);
  // the same choice as guard.js: a "mode" written in allow.json wins, otherwise each rule's own default
  const mode = allow && (allow.mode === 'ask' || allow.mode === 'deny') ? allow.mode : null;
  console.log(t.rulesTitle);
  console.log('');
  console.log(t.rulesHead);
  console.log('|---|---|---|');
  for (const r of RULES) {
    const title = lang === 'en' ? r.title_en || r.title : r.title;
    const ask = (mode || r.decision || 'deny') === 'ask';
    console.log(`| ${r.id} | ${title} | ${off.has(r.id) ? t.off : ask ? t.onAsk : t.on} |`);
  }
  console.log('');
  console.log(t.mode(mode));
  if (allow && Array.isArray(allow.commands) && allow.commands.length) console.log(t.commands(allow.commands));
  if (broken) console.log(t.broken);
  console.log('');
  console.log(t.howOff);
}

function main(argv) {
  let dir = process.cwd();
  let rules = false;
  let all = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--rules') rules = true;
    else if (argv[i] === '--all') all = true;
    else if (argv[i] === '--dir') dir = argv[++i] || dir;
  }
  const project = findProject(dir);
  const { allow, broken } = readAllow(project);
  const lang = pickLang(allow && allow.lang);
  const t = T[lang] || T.ja;
  if (rules) showRules(allow, broken, t, lang);
  else showLog(project, all, t);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
