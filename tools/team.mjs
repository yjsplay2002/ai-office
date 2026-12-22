// Run an office role with its configured CLI. The dashboard consumes JSONL;
// interactive PMs use the same entry point and receive the final report on stdout.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readAgent, readPm, pmArgs, checkCodexModel, checkCodexEffort } from './staff.mjs';
import { isResult } from './map.mjs';

export function officeTeam(root) {
  const config = path.join(root, '.claude', 'ai-office.json');
  const team = new Map([['pm', { ...readPm(existsSync(config) ? readFileSync(config, 'utf8') : ''), id: 'pm' }]]);
  const dir = path.join(root, '.claude', 'agents');
  for (const file of existsSync(dir) ? readdirSync(dir) : []) {
    if (!file.endsWith('.md')) continue;
    const text = readFileSync(path.join(dir, file), 'utf8');
    const fm = /^---\r?\n([\s\S]*?)\r?\n---\s*/.exec(text);
    const id = fm?.[1].match(/^name:[ \t]*(\S+)[ \t]*$/m)?.[1] || file.slice(0, -3);
    if (!/^[\w-]+$/.test(id) || id === 'pm') continue;
    const title = fm?.[1].match(/^description:[ \t]*(.*)$/m)?.[1].trim().split('.')[0] || '';
    team.set(id, { ...readAgent(text, id), title, file: path.join(dir, file), body: text.slice(fm?.[0].length || 0),
      tools: fm?.[1].match(/^tools:[ \t]*(.*)$/m)?.[1] });
  }
  return team;
}

// npm's Windows .cmd shims interpolate their arguments through cmd.exe.
// Use the executable or Node entry point directly, including paths with spaces.
export function executable(name) {
  if (process.platform !== 'win32') return [name];
  for (const raw of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const dir = raw.replace(/^"|"$/g, '');
    const pkg = path.join(dir, 'node_modules', name === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code');
    const exe = path.join(dir, name + '.exe');
    if (existsSync(exe)) return [exe];
    const native = path.join(pkg, 'bin', name + '.exe');
    if (existsSync(native)) return [native];
    const entry = path.join(pkg, name === 'codex' ? 'bin/codex.js' : 'cli.js');
    if (existsSync(entry)) return [process.execPath, entry];
  }
  throw new Error(`${name} CLI 실행 파일을 PATH에서 찾을 수 없습니다`);
}

const message = (content) => ({ type: 'assistant', message: { content: [content] } });
const report = (result, error = false) => ({ type: 'result', result, is_error: error, num_turns: 1 });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const userLine = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';
const STEER = '[대표 추가 지시 · 작업 중 전달] 질문이면 지금 바로 답한다. 일하던 팀원은 백그라운드에서 계속 일하고, 끝나면 알림이 온다. 방향이 바뀌면 그 팀원에게 SendMessage로 전하고 같은 일을 새로 맡기지 않는다. 최종 보고는 팀원이 모두 끝난 뒤에 한다.\n';
const addUsage = (a = {}, b = {}) => {
  const sum = structuredClone(a);
  for (const [model, u] of Object.entries(b)) for (const [k, v] of Object.entries(u)) if (typeof v === 'number') (sum[model] ??= {})[k] = (sum[model][k] || 0) + v;
  return sum;
};
// New complete lines of the run's inbox file (.office-runs/<id>.in), where the dashboard puts comments for a run in progress.
export function inbox(file) {
  let pos = 0;
  return () => {
    let data; try { data = readFileSync(file).subarray(pos); } catch { return []; }
    const end = data.lastIndexOf(10);
    if (end < 0) return [];
    pos += end + 1;
    return data.subarray(0, end).toString('utf8').split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  };
}

export function cliArgs(role, { resume, dashboard, managed }) {
  if (resume && !uuid.test(resume)) throw new Error('잘못된 세션 ID');
  if (role.provider === 'codex') {
    const allowed = role.tools?.split(/\s*,\s*/);
    const args = ['exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--disable', 'apps',
      '--disable', 'multi_agent', '-c', 'approval_policy="never"', '--sandbox',
      !allowed || allowed.some((name) => ['Write', 'Edit', 'Bash'].includes(name)) ? 'workspace-write' : 'read-only'];
    if (allowed && !allowed.includes('Bash')) args.push('--disable', 'shell_tool', '--disable', 'unified_exec');
    if (role.model !== 'inherit') args.push('--model', checkCodexModel(role.model));
    if (role.effort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(checkCodexEffort(role.effort)));
    if (resume) args.push('resume', resume);
    return [...args, '-'];
  }
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--disable-slash-commands'];
  if (dashboard) args.push('--permission-mode', 'bypassPermissions');
  if (resume) args.push('--resume', resume);
  if (role.id !== 'pm') args.push('--agent', role.id);
  args.push(...pmArgs(role.id === 'pm' ? role : { effort: role.effort }), '--allowedTools',
    'WebSearch,WebFetch,Bash(git add:*),Bash(git commit:*),Bash(git status:*),Bash(git log:*),Bash(git diff:*)',
    '--disallowedTools', managed ? 'Agent,Task,SendMessage,mcp__plugin_telegram_telegram' : 'mcp__plugin_telegram_telegram');
  return args;
}

export function codexEvents() {
  let last = '';
  return (e) => {
    if (e.type === 'thread.started') return [{ type: 'system', subtype: 'init', session_id: e.thread_id, provider: 'codex' }];
    if (e.type === 'turn.failed') return [report(e.error?.message || 'Codex 실행 실패', true)];
    if (e.type === 'turn.completed') {
      const result = last.trim() ? report(last) : report('Codex가 최종 보고를 반환하지 않았습니다', true);
      if (e.usage) {
        const cache = e.usage.cached_input_tokens || 0;
        result.model_usage_since_last_result = { codex: { inputTokens: Math.max(0, (e.usage.input_tokens || 0) - cache), cacheReadInputTokens: cache, outputTokens: e.usage.output_tokens || 0 } };
      }
      return [result];
    }
    const item = e.item;
    if (e.type !== 'item.completed' || !item) return [];
    if (item.type === 'agent_message') {
      last = item.text || '';
      return [message({ type: 'text', text: last })];
    }
    const tool = (name, input) => message({ type: 'tool_use', id: item.id, name, input });
    if (item.type === 'command_execution') return [tool('Bash', { command: item.command })];
    if (item.type === 'file_change') return (item.changes || []).map((f) => tool('Edit', { file_path: f.path }));
    if (item.type === 'web_search') return [tool('WebSearch', { query: item.query })];
    return [];
  };
}

async function runTurn(role, prompt, options, emit) {
  const provider = role.provider || 'claude';
  const [cmd, ...prefix] = executable(provider);
  const child = spawn(cmd, [...prefix, ...cliArgs(role, options)], {
    cwd: options.root, windowsHide: true, stdio: 'pipe',
    // Without steering nobody needs the PM mid-run, and claude -p stops background agents ~10 min after its input ends: keep them in the foreground.
    env: { ...process.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: options.steer ? undefined : '1' },
  });
  const exit = new Promise((ok) => {
    child.on('error', (e) => ok(e.message));
    child.on('close', (code, signal) => ok(code === 0 ? '' : String(signal || code)));
  });
  let diagnostic = '', session = options.resume, result, started = false;
  child.stderr.setEncoding('utf8').on('data', (s) => { diagnostic = (diagnostic + s).slice(-1500); });
  child.stdin.on('error', () => {}); // An early CLI exit is reported below.
  const intro = provider === 'codex' && role.id !== 'pm'
    ? `이 작업에서는 PM이 아니라 ${role.id} 담당이다. 역할 지시서와 위임 수준을 따른다.\n${role.body}\n\n` : '';
  // Claude's stdin stays open until its result, so a comment can reach the turn in progress (at its next tool boundary).
  // A foreground Agent call would hold that boundary until the member finishes, so a comment first moves running members to the background.
  // codex exec reads one prompt and cannot take more.
  const claude = provider === 'claude';
  if (claude) child.stdin.write(userLine(prompt)); else child.stdin.end(intro + prompt);
  const front = new Set();   // Agent calls the PM is blocked on
  let steered = false, tasks = [], shellWait, stopped = false;   // steered: a comment was sent in this turn. tasks: running in the background
  const members = () => tasks.some((t) => t.task_type === 'local_agent');
  const control = (request) => child.stdin.write(JSON.stringify({ type: 'control_request', request_id: randomUUID(), request }) + '\n');
  const release = () => {
    for (const id of front) control({ subtype: 'background_tasks', tool_use_id: id });
    front.clear();
  };
  const finish = () => { clearInterval(steer); if (claude) child.stdin.end(); };
  // Only commands (say, a dev server) are left after the report. claude would stay up to ~10 min for them, holding back the report and new comments.
  const stopShells = () => { stopped = true; clearInterval(steer); for (const t of tasks) control({ subtype: 'stop_task', task_id: t.task_id }); };
  const steer = claude && options.steer ? setInterval(() => {
    for (const c of options.steer()) {
      steered = true;
      release();
      child.stdin.write(userLine(STEER + c.text));
      emit({ type: 'office_steer', comment: c.id, text: c.text });   // 받았다는 표시: 서버가 대기 댓글에서 뺀다
    }
  }, 500) : null;
  const translate = codexEvents();
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    let raw;
    try { raw = JSON.parse(line); } catch { continue; }
    for (const event of provider === 'codex' ? translate(raw) : [raw]) {
      if (!event.parent_tool_use_id && event.type === 'system' && event.subtype === 'init') { session = event.session_id; started = true; }
      if (steer && event.type === 'system') {
        if (event.subtype === 'task_started' && event.task_type === 'local_agent' && event.spawn_depth === 1 && !event.is_backgrounded) {
          front.add(event.tool_use_id);
          if (steered) release();   // called before the PM read the comment: it must not wait for this member either
        }
        if (event.subtype === 'task_notification') front.delete(event.tool_use_id);
        if (event.subtype === 'background_tasks_changed') { tasks = event.tasks; if (stopped && !tasks.length) finish(); }
      }
      // A top-level result ends the input, also the empty one isResult skips: otherwise Claude would wait on stdin forever.
      // While members still run in the background it is only an answer; their reports start the PM's next turn.
      const interim = members();
      if (!event.parent_tool_use_id && event.type === 'result') {
        steered = false;
        clearTimeout(shellWait);
        if (!tasks.length) finish();
        else if (!interim && !stopped) shellWait = setTimeout(() => { if (!members()) stopShells(); }, options.shellWait ?? 60000);
      }
      if (!event.parent_tool_use_id && isResult(event)) {
        // A comment written just before the result runs as one more turn: the last result is the report, usage adds up.
        // shortcut: subagent_stats는 마지막 턴 것만 남음, 늦은 댓글 턴이 dev를 또 부르면 dev 횟수가 덜 잡힘.
        if (result?.model_usage_since_last_result) event.model_usage_since_last_result = addUsage(result.model_usage_since_last_result, event.model_usage_since_last_result);
        result = stopped && result ? { ...event, result: result.result, is_error: result.is_error } : event;   // the turn after stopping commands is not the report
        if (interim) emit({ type: 'office_answer' });   // tells the server to post what the PM just said now, not with the next event
      } else emit(event);
    }
  }
  clearInterval(steer);
  clearTimeout(shellWait);
  const failure = await exit;
  if (!result || (failure && !result.is_error)) result = report(`${provider} (${role.id}) 실행 실패: ${diagnostic.trim() || failure || '최종 보고 없음'}`, true);
  if (options.dashboard && (role.id !== 'pm' || provider === 'codex')) {
    const models = Object.entries(result.model_usage_since_last_result || {});
    const tokens = models.length ? { in: 0, cache: 0, write: 0, out: 0 } : null;
    for (const [, u] of models) {
      tokens.in += u.inputTokens || 0;
      tokens.cache += u.cacheReadInputTokens || 0;
      tokens.write += u.cacheCreationInputTokens || 0;
      tokens.out += u.outputTokens || 0;
    }
    emit({ type: 'office_usage', key: randomUUID(), role: role.id, session, tokens, provider, ok: !result.is_error,
      model: provider === 'claude' ? models[0]?.[0] : undefined });
  }
  return { session, result, started };
}

function requests(text) {
  try {
    const obj = JSON.parse(String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    return Array.isArray(obj?.office_delegate) ? obj.office_delegate : null;
  } catch { return null; }
}

// Worker events use the same parent tool IDs as Claude's native Agent events.
// Only the PM's final turn becomes a dashboard result / confirmation TODO.
export async function runOffice(team, id, prompt, options, emit, turn = runTurn) {
  const role = team.get(id);
  if (!role) throw new Error(`등록되지 않은 팀원: ${id}`);
  const mixed = [...team.values()].some((r) => r.provider === 'codex');
  const managed = id === 'pm' && mixed;
  const members = [...team.values()].filter((r) => r.id !== 'pm');
  const guide = managed ? '\n\n[오피스 팀 위임] ' + members.map((r) => `${r.id} (${r.provider || 'claude'}, ${r.role})`).join(', ') +
    '\n이 실행에서는 팀원 호출을 오피스 서버가 담당한다. 맡길 일이 있으면 마지막 응답으로 {"office_delegate":[{"role":"역할 ID","task":"작업 지시"}]} JSON만 출력하고 멈춘다. 서버가 결과를 돌려주면 다음 위임 또는 최종 보고를 한다. Agent, SendMessage, 셸로 팀원을 직접 실행하지 않는다.' : '';
  let resume = options.resume;
  let input = prompt;
  const workerSessions = new Map(Object.entries(options.workers || {}));   // 같은 스레드의 앞 실행에서 쓴 팀원 세션(서버가 넘김)
  for (;;) {
    const { session, result } = await turn(role, input + guide, { ...options, resume, managed }, (e) => {
      if (managed && e.message?.content?.some((c) => c.type === 'text' && requests(c.text))) return;
      emit(e);
    });
    const batch = managed && !result.is_error && requests(result.result);
    if (!batch) { emit(result); return result; }
    if (!session || !batch.length || batch.some((r) => !r || r.role === 'pm' || !team.has(r.role) || typeof r.task !== 'string' || !r.task.trim())) throw new Error('PM이 보낸 팀원 배정을 확인하세요');
    if (new Set(batch.map((r) => r.role)).size !== batch.length) throw new Error('한 배정에서 같은 팀원에게는 작업을 하나로 묶어 주세요');
    const answers = await Promise.all(batch.map(async ({ role: member, task }) => {
      const call = randomUUID(), worker = team.get(member);
      emit(message({ type: 'tool_use', name: 'Agent', id: call, input: { subagent_type: member, description: task, prompt: task } }));
      let answer;
      try {
        const forward = (e) => {
          if (e.type === 'assistant') emit({ ...e, parent_tool_use_id: call });
          if (e.type === 'office_usage') emit({ ...e, delegated: true });
        };
        const start = (resume) => turn(worker, task, { ...options, steer: undefined, managed: true, resume }, forward);
        let run = await start(workerSessions.get(member));
        if (workerSessions.has(member) && run.result.is_error && !run.started) run = await start();   // 이어 갈 세션이 없어졌으면 새 세션으로 한 번 더
        if (run.result.is_error) workerSessions.delete(member); else workerSessions.set(member, run.session);
        answer = run.result;
      } catch (e) { answer = report(e.message, true); }
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: call, content: answer.result, is_error: answer.is_error }] } });
      return { role: member, error: !!answer.is_error, report: answer.result };
    }));
    resume = session;
    input = '[팀원 실행 결과]\n' + JSON.stringify(answers);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [id = 'pm', ...args] = process.argv.slice(2);
  const dashboard = args[0] === '--office-json' && process.env.OFFICE_RUN === '1';
  const output = (e) => { if (dashboard) process.stdout.write(JSON.stringify(e) + '\n'); };
  try {
    const root = process.cwd(), team = officeTeam(root);
    if (id === '--list') {
      for (const role of team.values()) console.log([role.id, role.provider || 'claude', role.model, role.effort].filter(Boolean).join('\t'));
      process.exit(0);
    }
    let prompt = dashboard ? '' : args.join(' ');
    if (!prompt) { process.stdin.setEncoding('utf8'); for await (const s of process.stdin) prompt += s; }
    if (!prompt.trim()) throw new Error('작업 지시를 인자 또는 표준 입력으로 전달하세요');
    const options = { root, dashboard, resume: dashboard ? args[1] : undefined };
    if (dashboard && process.env.OFFICE_INBOX) options.steer = inbox(process.env.OFFICE_INBOX);
    if (dashboard && process.env.OFFICE_WORKERS) options.workers = JSON.parse(process.env.OFFICE_WORKERS);
    const result = await runOffice(team, id, prompt, options, output);
    if (!dashboard) console.log(result.result);
    if (result.is_error) process.exitCode = 1;
  } catch (err) {
    if (dashboard) output(report(err.message, true)); else console.error(err.message);
    process.exitCode = 1;
  }
}
