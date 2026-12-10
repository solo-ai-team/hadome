#!/usr/bin/env node
'use strict';
// PostToolUse / PostToolUseFailure hook: count what happened in this conversation. Writes only to <project>/.hadome/ on this computer.
// Claude Code calls PostToolUse only after a tool succeeded; a failed command (exit code not 0) calls PostToolUseFailure instead.
// Stored per event: the time, the kind ("edit" or "command"), "failed": true for a failed command, and for edits the changed
// file's path relative to the project. A failed edit changed nothing, so it is not counted.
// The text of commands is NOT stored (it can contain secrets typed inline). Nothing is sent anywhere.

const path = require('path');
const { readStdinJson, projectDir, appendEvent } = require('./lib');

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

function main() {
  const input = readStdinJson();
  if (!input) return 0;
  const tool = input.tool_name || '';
  const project = projectDir(input);
  const failed = input.hook_event_name === 'PostToolUseFailure';
  if (EDIT_TOOLS.has(tool)) {
    if (failed) return 0;
    const ti = input.tool_input || {};
    const abs = ti.file_path || ti.notebook_path || '';
    let rel = abs ? path.relative(project, abs).replace(/\\/g, '/') : '';
    if (rel.startsWith('..') || path.isAbsolute(rel)) rel = '(project outside)/' + path.basename(abs);
    appendEvent(project, input.session_id, { kind: 'edit', file: rel });
  } else if (SHELL_TOOLS.has(tool)) {
    appendEvent(project, input.session_id, failed ? { kind: 'command', failed: true } : { kind: 'command' });
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  process.stderr.write('[hadome] record error: ' + (e && e.message) + '\n');
  process.exitCode = 0;
}
