#!/usr/bin/env node
'use strict';
// Stop / SessionEnd hook: turn this conversation's events into ONE line of <project>/.hadome/worklog.jsonl.
// The line for a conversation is updated in place each time Claude finishes a reply, so a conversation stays one line.
// Never blocks Claude and never prints a decision. Nothing is sent anywhere.

const path = require('path');
const { readStdinJson, projectDir, dataDir, appendEvent, sessionEventsFile, readJsonLines, writeAtomic, safeId } = require('./lib');

const pad = (n) => String(n).padStart(2, '0');
function localDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function localTime(d) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function summarize(events, sessionId) {
  const times = events.map((e) => new Date(e.t)).filter((d) => !isNaN(d));
  const start = times.length ? new Date(Math.min(...times)) : new Date();
  const end = times.length ? new Date(Math.max(...times)) : new Date();
  const files = new Set(events.filter((e) => e.kind === 'edit' && e.file).map((e) => e.file));
  return {
    session: safeId(sessionId).slice(0, 8),
    date: localDate(start),
    start: localTime(start),
    end: localTime(end),
    files_changed: files.size,
    edits: events.filter((e) => e.kind === 'edit').length,
    commands: events.filter((e) => e.kind === 'command').length,
    failed: events.filter((e) => e.kind === 'command' && e.failed === true).length,
    stopped: events.filter((e) => e.kind === 'stopped').length,
    asked: events.filter((e) => e.kind === 'asked').length, // 0.2.12: asked the person instead of stopping
    replies: events.filter((e) => e.kind === 'turn').length,
    _sid: safeId(sessionId),
  };
}

function upsert(logFile, row) {
  const rows = readJsonLines(logFile).filter((r) => r._sid !== row._sid);
  rows.push(row);
  rows.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  writeAtomic(logFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function main() {
  const input = readStdinJson();
  if (!input) return 0;
  const project = projectDir(input);
  const sid = input.session_id;
  if (input.hook_event_name !== 'SessionEnd') appendEvent(project, sid, { kind: 'turn' });
  const eventsFile = sessionEventsFile(project, sid);
  const events = readJsonLines(eventsFile);
  // A conversation with no file edits, no commands, no stops and no asks is not worth a line.
  if (!events.some((e) => e.kind === 'edit' || e.kind === 'command' || e.kind === 'stopped' || e.kind === 'asked')) return 0;
  upsert(path.join(dataDir(project), 'worklog.jsonl'), summarize(events, sid));
  return 0;
}

module.exports = { summarize };

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (e) {
    process.stderr.write('[hadome] summarize error: ' + (e && e.message) + '\n');
    process.exitCode = 0;
  }
}
