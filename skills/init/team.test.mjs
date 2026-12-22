// Exercise both real process boundaries without invoking a model or reading CLI credentials.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scaffold } from './scaffold.mjs';
import { cliArgs, codexEvents, runOffice } from '../../tools/team.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'office mixed-'));
const bin = path.join(root, 'bin');
const env = { ...process.env, OFFICE_CHILD: '1', OFFICE_RUN: '1' };
for (const k of Object.keys(env)) if (/^(path$|TELEGRAM_|SLACK_)/i.test(k)) delete env[k];
env.PATH = bin;
const trace = () => readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const fixture = `
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
const provider = args.includes('-p') ? 'claude' : 'codex';
const resume = args.indexOf(provider === 'claude' ? '--resume' : 'resume');
const session = resume >= 0 ? args[resume + 1] : randomUUID();
// Claude takes JSON lines and stays open until stdin ends; a WAIT prompt answers only after a second line (a comment sent mid-turn).
// A SHELL prompt leaves a command running after its report; stop_task ends it and starts one more turn.
// A BLOCK prompt is a PM stuck in a foreground Agent call: it reads the comment only after both of its calls are moved to the background.
const lines = [], moved = [];
const print = e => console.log(JSON.stringify(e));
function blocked(m) {
  const start = id => print({ type: 'system', subtype: 'task_started', task_type: 'local_agent', spawn_depth: 1, is_backgrounded: false, subagent_type: 'dev', task_id: 'agent-' + id, tool_use_id: id });
  const say = text => { print({ type: 'assistant', message: { content: [{ type: 'text', text }] } }); print({ type: 'result', num_turns: 1, result: text, model_usage_since_last_result: { test: { inputTokens: 10 } } }); };
  const running = n => print({ type: 'system', subtype: 'background_tasks_changed', tasks: Array(n).fill({ task_type: 'local_agent' }) });
  if (m.type === 'control_request') { moved.push(m.request.tool_use_id); running(moved.length); }
  else if (lines.push(m.message.content) === 1) { print({ type: 'system', subtype: 'init', session_id: session }); start('call-1'); }
  else start('call-2');
  if (moved.join() !== 'call-1,call-2') return;
  say('ANSWER ' + lines[1].split('\\n').at(-1));
  setTimeout(() => { running(0); say('ALL DONE'); }, 300);
}
if (provider === 'codex') answer(fs.readFileSync(0, 'utf8'));
else require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.request?.subtype === 'stop_task') {
    print({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    return print({ type: 'result', num_turns: 1, result: 'stopped ' + m.request.task_id });
  }
  if (m.message?.content.includes('SHELL')) {
    print({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'sh-1', task_type: 'local_bash' }] });
    return print({ type: 'result', num_turns: 1, result: 'REPORT' });
  }
  if (lines[0]?.includes('BLOCK') || m.message?.content.includes('BLOCK')) return blocked(m);
  lines.push(m.message.content);
  if (lines.length === 1 && !lines[0].includes('WAIT')) answer(lines[0]);
  if (lines.length === 2) answer(lines[0], lines[1]);
});
function answer(prompt, extra) {
fs.appendFileSync('calls.jsonl', JSON.stringify({ provider, args, prompt, session }) + '\\n');
const worker = args.includes('--agent') || prompt.includes('아니라 dev 담당');
const reply = extra ? 'STEERED ' + extra : worker ? 'DEV_REPORT' : prompt.startsWith('[팀원 실행 결과]') ? 'FINAL ' + JSON.parse(prompt.split('\\n')[1])[0].report
  : JSON.stringify({ office_delegate: [{ role: 'dev', task: '작업 "A&B" 확인' }] });
if (provider === 'claude') {
  print({ type: 'system', subtype: 'init', session_id: session });
  print({ type: 'assistant', message: {content: [{ type: 'text', text: reply }]} });
  print({ type: 'result', num_turns: 1, result: reply, model_usage_since_last_result: { test: {inputTokens: 10} } });
} else {
  print({ type: 'thread.started', thread_id: session });
  print({ type: 'item.completed', item: { type: 'agent_message', text: reply } });
  print({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 } });
}
}
`;
let server;
try {
  for (const [name, entry] of [['claude', '@anthropic-ai/claude-code/cli.js'], ['codex', '@openai/codex/bin/codex.js']]) {
    const file = process.platform === 'win32' ? path.join(bin, 'node_modules', entry) : path.join(bin, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '#!' + process.execPath + '\n' + fixture, { mode: 0o755 });
  }
  scaffold({ roles: [{ name: 'dev', level: 'partial', provider: 'codex' }] }, root);
  const terminal = spawnSync(process.execPath, ['tools/team.mjs', 'pm', '개발 확인'], { cwd: root, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(terminal.status, 0, terminal.stderr);
  assert.equal(terminal.stdout.trim(), 'FINAL DEV_REPORT');
  const first = trace();
  assert.deepEqual(first.map((e) => e.provider), ['claude', 'codex', 'claude']);
  assert.equal(first[0].session, first[2].session);
  assert.match(first[1].prompt, /일부 위임/);
  assert.match(first[1].prompt, /작업 "A&B" 확인/);
  assert.ok(!first[0].args.includes('bypassPermissions'));

  server = spawn(process.execPath, ['tools/office.mjs'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let banner = '', base;
  const signal = AbortSignal.timeout(10000);
  while (!base) {
    const [chunk] = await once(server.stdout, 'data', { signal });
    banner += chunk;
    base = banner.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/)?.[0];
  }
  async function api(endpoint, data) {
    const res = await fetch(base + '/api/' + endpoint, data && { method: 'POST', body: JSON.stringify(data) });
    assert.ok(res.ok, await res.clone().text());
    return res.json();
  }
  async function idle() {
    for (let i = 0; i < 150; i++) { if (!(await api('board')).runs) return; await delay(100); }
    assert.fail('Dashboard run timed out');
  }
  await api('run', { prompt: '개발 확인' });
  await idle();
  const stats = await api('usage');
  assert.deepEqual(stats.find((r) => r.agent === 'dev').total, { in: 7, write: 0, cache: 3, out: 2 });
  await api('staff', { id: 'dev', provider: 'claude', model: 'opus' });
  await api('staff', { id: 'pm', provider: 'codex', model: 'fixture-model', effort: 'high' });
  await api('comment', { thread: 1, text: '다시 확인' });
  await idle();
  const switched = trace().slice(-3);
  assert.deepEqual(switched.map((e) => e.provider), ['codex', 'claude', 'codex']);
  assert.match(switched[0].prompt, /FINAL DEV_REPORT/);
  assert.ok(!switched[0].args.includes('resume'));
  assert.ok(switched[0].args.includes('fixture-model'));
  assert.ok(switched[1].args.includes('--agent'));
  assert.ok(!switched[1].args.includes('--resume'));   // PM이 새 세션이고 dev의 실행 도구도 바뀌었다: 옛 Codex 세션을 잇지 않는다
  assert.equal(switched[0].session, switched[2].session);
  await api('comment', { thread: 1, text: '같은 세션' });
  await idle();
  assert.ok(trace().at(-3).args.includes('resume'));
  // 스레드의 다음 실행에서 팀원도 앞 실행의 세션을 이어 간다
  assert.equal(trace().at(-2).args[trace().at(-2).args.indexOf('--resume') + 1], switched[1].session);
  const history = readFileSync(path.join(root, '.office-runs/history.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(history.filter((e) => e.type === 'result').length, 3);
  assert.ok(history.filter((e) => e.type === 'result').every((e) => e.result === 'FINAL DEV_REPORT'));
  assert.ok(history.some((e) => e.parent_tool_use_id && e.message.content[0].text === 'DEV_REPORT'));
  assert.throws(() => cliArgs({ provider: 'codex' }, { resume: 'not-a-session' }), /세션/);
  assert.equal(codexEvents()({ type: 'turn.failed', error: { message: 'authentication failed' } })[0].is_error, true);
  // 진행 중인 Claude PM에게 댓글이 바로 전해지고, 따로 실행을 만들지 않는다
  await api('staff', { id: 'pm', provider: 'claude', model: 'opus' });
  await api('run', { prompt: 'WAIT 새 작업' });
  await api('comment', { thread: 4, text: '방향 수정' });
  await idle();
  const after = readFileSync(path.join(root, '.office-runs/history.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(after.find((e) => e.type === 'office_steer')?.text, '방향 수정');
  assert.match(after.findLast((e) => e.type === 'result').result, /^STEERED .*\n방향 수정$/);
  assert.ok(!after.some((e) => e._run === 5));
  assert.equal((await api('thread-usage?thread=4')).pending, 0);
  // 팀원 호출에 막혀 있던 PM도 댓글에 바로 답하고, 최종 보고는 팀원이 끝난 뒤 한 번만 한다
  await api('staff', { id: 'dev', provider: 'claude', model: 'opus' });
  await api('run', { prompt: 'BLOCK 긴 작업' });
  await delay(1000);
  await api('comment', { thread: 5, text: '어떻게 진행 중?' });
  await idle();
  const block = readFileSync(path.join(root, '.office-runs/history.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter((e) => e._run === 5);
  const said = block.findIndex((e) => e.message?.content[0].text === 'ANSWER 어떻게 진행 중?');
  assert.ok(said > 0 && block[said + 1].type === 'office_answer');
  assert.deepEqual(block.filter((e) => e.type === 'result').map((e) => [e.result, e.model_usage_since_last_result.test.inputTokens]), [['ALL DONE', 20]]);
  assert.equal(JSON.parse(readFileSync(path.join(root, '.office-runs/threads.json'), 'utf8')).runs[5].devAgent, 'agent-call-2');
  // 최종 보고 뒤에 남은 백그라운드 명령은 잠시 기다렸다가 멈추고, 보고는 그대로 둔다
  const PATH = process.env.PATH;
  process.env.PATH = bin;
  try { assert.equal((await runOffice(new Map([['pm', { id: 'pm' }]]), 'pm', 'SHELL', { root, steer: () => [], shellWait: 200 }, () => {})).result, 'REPORT'); } finally { process.env.PATH = PATH; }
  // 넘겨받은 팀원 세션이 사라졌으면 새 세션으로 한 번 더 맡기고, 실패한 세션은 다시 쓰지 않는다
  const turns = [], pmSays = [JSON.stringify({ office_delegate: [{ role: 'dev', task: 'a' }] }), JSON.stringify({ office_delegate: [{ role: 'dev', task: 'b' }] }), 'END'];
  const fake = async (role, input, o) => {
    turns.push([role.id, o.resume, typeof o.steer]);
    if (role.id === 'pm') return { session: '00000000-0000-0000-0000-000000000001', result: { type: 'result', result: pmSays.shift() }, started: true };
    return o.resume === 'gone' ? { session: 'gone', result: { is_error: true, result: 'no session' }, started: false } : { session: 'fresh', result: { result: 'ok' }, started: true };
  };
  const team = new Map([['pm', { id: 'pm' }], ['dev', { id: 'dev', provider: 'codex' }]]);
  assert.equal((await runOffice(team, 'pm', '일', { workers: { dev: 'gone' }, steer: () => [] }, () => {}, fake)).result, 'END');
  assert.deepEqual(turns, [['pm', undefined, 'function'], ['dev', 'gone', 'undefined'], ['dev', undefined, 'undefined'],
    ['pm', '00000000-0000-0000-0000-000000000001', 'function'], ['dev', 'fresh', 'undefined'], ['pm', '00000000-0000-0000-0000-000000000001', 'function']]);
  console.log('mixed team terminal, dashboard, usage, provider switch, resume, worker sessions and mid-run comments ok');
} finally {
  if (server && server.exitCode == null) { const closed = once(server, 'close'); server.kill(); await closed; }
  rmSync(root, { recursive: true, force: true });
}
