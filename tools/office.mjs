// AI 오피스 서버: node tools/office.mjs [--replay tools/fixtures/demo-run.jsonl] [--port 4747]
// 팀원별 CLI 이벤트 → SSE → 3D 오피스.
import http from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, existsSync, mkdirSync, openSync, readSync, closeSync, rmSync, createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseTodos, answerTodo, dismissTodo, settleTodo, uploadPlan, addRunReport, followUp, resolvedIds, keptIds, byComment, staleChecks, SUPERSEDED, RESOLVED, TIDIED } from './todos.mjs';
import { threadStore } from './threads.mjs';
import { usage, threadUsage } from './usage.mjs';
import { mediaFile, byteRange } from './files.mjs';
import { telegramConfig, createTelegram } from './telegram.mjs';
import { slackConfig, createSlack, writeApps } from './slack.mjs';
import { loadLog, lastRun, noise, KEEP_LINES, SEND_LINES, slimLine, todoThread, linkAnswers, ANSWER_HEAD, keepRuns, tail, threadInfo as threadOf, staleSession } from './eventlog.mjs';
import { readAgent, editAgent, readPm, editPm } from './staff.mjs';
import { updateTools } from './update.mjs';
import { judgePrompt, parseVerdict } from './topic.mjs';
import { createMapper, isResult } from './map.mjs';
import { brief } from './brief.mjs';
import { officeTeam, executable, cliArgs, codexEvents } from './team.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const board = path.join(root, 'board');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const replay = arg('--replay');
// 감독 프로세스: 서버는 자식으로 돈다. 띄울 때마다 설치된 플러그인의 tools/를 이 프로젝트에 맞추고(플러그인 업데이트 반영),
// 대시보드 재시작 버튼(자식 종료 코드 75)이면 같은 포트로 다시 띄운다. Ctrl+C는 둘 다에 간다.
const RESTART = 75;
if (!process.env.OFFICE_CHILD) {
  const argv = process.argv.slice(1).concat(arg('--port') ? [] : ['--port', String(await freePort(4747))]);
  const run = () => {
    if (!existsSync(path.join(root, '.claude-plugin'))) {   // 플러그인 저장소 자체에서는 맞추지 않는다(그곳이 원본)
      try {
        const u = updateTools(here);
        if (u) console.log(`플러그인 ${u.version} 반영: tools/ ${u.changed.join(', ') || '(바뀐 파일 없음)'}`);
      } catch (e) { console.error('플러그인 tools/ 맞추기 실패(지금 코드로 계속):', e.message); }
    }
    spawn(process.execPath, argv, { stdio: 'inherit', env: { ...process.env, OFFICE_CHILD: '1' } })
      .on('exit', (code) => (code === RESTART ? run() : process.exit(code ?? 1)));
  };
  run();
  await new Promise(() => {});   // 아래는 자식(서버)만 실행한다
}
// 한 PC에 팀(프로젝트)이 여럿일 수 있어, --port가 없으면 4747부터 비어 있는 포트를 쓴다.
const port = arg('--port') ? Number(arg('--port')) : await freePort(4747);
// shortcut: 확인과 실제 listen 사이에 다른 프로세스가 끼어들 수 있음, 그때는 아래 listen 오류로 종료되니 다시 실행.
async function freePort(p) {
  while (!(await new Promise((ok) => { const s = net.createServer().once('error', () => ok(false)).listen(p, '127.0.0.1', () => s.close(() => ok(true))); }))) p++;
  return p;
}

const runs = new Map();   // run id -> { pid, poll } (or replay { timer }). Several run at once.
// Each claude run is a detached process writing to .office-runs/<id>.jsonl, so this server can restart
// without killing or blocking it: on boot it re-attaches to every run still listed there.
const runDir = path.join(root, '.office-runs');
mkdirSync(runDir, { recursive: true });
// 대시보드 기록: 방송한 줄은 모두 history.jsonl에도 남겨 서버를 다시 켜도 대화 내역·보고함·히스토리 카드가 돌아온다.
// 부팅 때 7일·5000줄로 줄이고(뺀 줄은 history-archive.jsonl에 옮겨 둔다), 다시 붙는 실행(파일이 남은 실행)의 옛 줄은 지운다 — 그 실행이 처음부터 다시 보내므로 중복이 안 생긴다.
const histFile = path.join(runDir, 'history.jsonl');
const reattach = readdirSync(runDir).filter((f) => /^\d+\.json$/.test(f))
  .map((f) => { try { return JSON.parse(readFileSync(path.join(runDir, f), 'utf8')); } catch { return null; } }).filter(Boolean);
const todosFile = path.join(board, 'todos.md');
const todos = () => (existsSync(todosFile) ? parseTodos(readFileSync(todosFile, 'utf8')) : []);
// 옛 기록의 TODO 답 실행도 원래 작업 스레드로 옮기고(부팅마다 다시 계산), 열린 TODO가 걸린 스레드는 7일·5000줄이 지나도 남긴다.
// shortcut: keep은 부팅 때만 계산. 서버를 며칠씩 켜 두면 그사이 생긴 TODO의 스레드는 다음 부팅 때부터 지켜진다.
let history = loadLog(existsSync(histFile) ? readFileSync(histFile, 'utf8') : '', { drop: new Set(reattach.map((m) => m.id)), days: Infinity, max: Infinity });
try { history = linkAnswers(history, todos()); } catch {}
const threads = threadStore(path.join(runDir, 'threads.json'));
for (const line of history) threads.record(JSON.parse(line), false);
threads.save();
let keep = new Set();
try { keep = keepRuns(history, todos()); } catch {}
const full = history;
history = loadLog(history.join('\n'), { keep });
{ const kept = new Set(history), old = full.filter((l) => !kept.has(l));   // 화면에서만 빼고 지우지 않는다: 7일 지난 줄은 history-archive.jsonl로
  if (old.length) appendFileSync(path.join(runDir, 'history-archive.jsonl'), old.join('\n') + '\n'); }
writeFileSync(histFile, history.length ? history.join('\n') + '\n' : '');
let nextRun = Math.max(lastRun(history), ...Object.keys(threads.state.runs).map(Number), ...reattach.map((m) => m.id)) + 1;   // 옛 기록의 실행 번호와 겹치지 않게
const clients = new Set();

function broadcast(obj) {
  obj = { _t: Date.now(), ...obj };
  threads.record(obj);
  const line = slimLine(JSON.stringify(obj));   // _t = when it happened, so replayed history keeps real times
  if (!noise(obj)) {
    history.push(line);
    if (history.length > KEEP_LINES * 1.2) history = tail(history, KEEP_LINES, keep);   // 파일은 다음 부팅 때 줄인다
    try { appendFileSync(histFile, line + '\n'); } catch {}
  }
  for (const res of clients) res.write(`data: ${line}\n\n`);
}
const office = (o) => broadcast({ type: '_office', ...o });
const busy = () => runs.size > 0;

// Independent instructions start immediately. Same-thread comments drain after the active run.
// thread = the run that started the dashboard thread this run belongs to (a CEO comment); resume = that thread's PM session.
// title: 목록에 보일 작업 제목(없으면 프롬프트에서), from: 새 주제로 갈라져 나온 원래 스레드, shown: 슬랙에 보일 짧은 글(댓글)
// agent: 이 실행을 PM 대신 그 팀원으로 돌린다(슬랙에서 팀원 봇을 멘션해 직접 시킨 일).
function startRun(prompt, { thread, resume, title, from, shown, agent, comments, slackShown } = {}) {
  const team = officeTeam(root);
  if (agent && !team.has(agent)) throw new Error('등록되지 않은 팀원');
  if (thread != null && !replay) try { const all = todos(); seenChecks(all.filter((t) => !t.done && t.type === '확인' && todoThread(t, history, all) === thread).map((t) => t.id), '스레드에서 이어 감'); } catch {}
  const member = team.get(agent || 'pm');
  const provider = member.provider || 'claude';
  const mixed = [...team.values()].some((a) => a.provider === 'codex');
  let context = '';
  if (resume && thread != null) {
    const previous = threadInfo(thread);
    if ((previous.provider || 'claude') !== provider || (previous.agent || undefined) !== agent) {
      context = threadContext(previous) + '\n\n';
      resume = undefined;
    }
  }
  const id = nextRun++, before = todoIds();
  if (slackShown !== '') slack?.runStarted({ id, thread: thread ?? id, prompt, title, from, shown: slackShown ?? shown });
  if (replay) {
    const send = (obj) => broadcast({ ...obj, _run: id });
    runs.set(id, null);
    send({ type: '_office', state: 'running', runs: runs.size, prompt, thread, title, from, agent, comments });
    const lines = readFileSync(path.resolve(root, replay), 'utf8').split('\n').filter(Boolean);
    let i = 0;
    const tick = () => {
      if (!runs.has(id)) return;
      if (i >= lines.length) { runs.delete(id); send({ type: '_office', state: busy() ? 'running' : 'idle', runs: runs.size, ended: true }); return drainComments(thread ?? id); }
      const obj = JSON.parse(lines[i++]);
      send(obj);
      if (isResult(obj)) reportTodo(id, prompt, obj, before, thread ?? id);
      runs.set(id, { timer: setTimeout(tick, 700) });
    };
    return tick();
  }
  // Prompt goes through stdin so Korean text and quotes never touch the shell.
  const base = path.join(runDir, String(id));
  const out = openSync(base + '.jsonl', 'a'), err = openSync(base + '.err', 'a');
  const argv = [path.join(here, 'team.mjs'), agent || 'pm', '--office-json'];
  // PM 세션을 이어 갈 때는 팀원도 이 스레드에서 쓰던 세션을 이어 간다(실행 도구가 그대로인 팀원만). PM이 새 세션이면 팀원도 새로 시작한다.
  const workerSessions = resume && !agent && mixed ? Object.fromEntries(Object.entries(threads.workers(thread))
    .filter(([role, w]) => w && team.has(role) && (team.get(role).provider || 'claude') === w.provider).map(([role, w]) => [role, w.session])) : {};
  if (resume) argv.push(resume);
  const child = spawn(process.execPath, argv, {
    cwd: root, detached: true, windowsHide: true, stdio: ['pipe', out, err],
    env: { ...process.env, OFFICE_RUN: '1', OFFICE_INBOX: base + '.in', OFFICE_WORKERS: JSON.stringify(workerSessions) },
  });
  closeSync(out); closeSync(err);
  child.on('error', () => {});   // a spawn failure shows up as an already-dead pid below
  child.stdin.on('error', () => {});   // 자식이 바로 죽으면 EPIPE가 나도 서버는 살린다
  const lastDev = resume && !agent && threads.lastDev(resume);
  const reuseDev = resume && !agent && !mixed ? '\n\n같은 기능의 작은 후속 수정이면 이 PM 세션의 직전 dev' + (lastDev ? ' (agentId ' + lastDev + ')' : '') + '에게 SendMessage해 이어 간다. 인계 기록을 남기고 끝낸 단계거나 재개할 수 없으면 board/dev/ 기록으로 새 dev를 부른다.' : '';
  child.stdin.end(context + prompt + threadTodoNote(thread) + reuseDev);   // 화면·슬랙에는 prompt만 보인다
  child.unref();
  const meta = { id, pid: child.pid, prompt, t: Date.now(), before, thread, title, from, agent, comments };
  writeFileSync(base + '.json', JSON.stringify(meta));
  attach(meta);
}

const ACT = { read: '읽음', search: '조사', run: '실행', write: '산출물' };   // office.html의 TACT와 같게
const RUN_FILES = ['.json', '.jsonl', '.err', '.jsonl.t', '.err.t', '.in'];   // .in = 진행 중인 실행에 전하는 댓글(team.mjs가 읽는다)
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Follow a run's output files until its process is gone, then finish it and delete the files.
// shortcut: liveness is by pid only; a pid reused while the server was down would look alive until it exits.
function attach({ id, pid, prompt, t: started, before = [], thread, title, from, agent, comments }) {
  const base = path.join(runDir, String(id));
  const send = (obj) => broadcast({ ...obj, _run: id });
  // 중간 보고: 대시보드와 같은 이벤트(map.mjs)로. 텔레그램엔 팀원 시작·끝만 무음으로, 슬랙엔 대시보드 스레드처럼
  // 팀원의 말·작업 줄까지 그 팀원 봇으로. LLM을 안 써서 토큰이 들지 않는다.
  const feed = createMapper(), calls = new Map(), th = thread ?? id, me = `run:${id}`;
  const nameOf = (a) => agents().find((x) => x.name === a)?.title || a || '임시 지원';
  let pmSay = '';   // PM의 말은 다음 일이 생길 때 보낸다: 마지막 말은 최종 보고와 같아서 두 번 올리지 않게
  // 팀원의 말도 하나씩 늦춰 보낸다: 마지막 말(결과 보고)은 '끝' 글에 첫 문단만 싣고 전문은 최종 보고 파일에(PM 보고와 겹치지 않게)
  // shortcut: 서버가 실행 도중 재시작되면 그 전 팀원 보고는 보고 파일에 빠짐, 문제 되면 .office-runs에 적어 두기
  const done = [];   // [{ who, text }] 이 실행의 팀원 결과 보고
  const sayWorker = (c) => { if (c?.say) { slack?.said(th, c.say.agent, nameOf(c.say.agent), c.say.text, c.say.id); c.say = null; } };
  const sayPm = () => { if (pmSay) slack?.said(th, agent, agent ? nameOf(agent) : '', pmSay, me); pmSay = ''; };
  const progress = (obj, ts) => {
    for (const ev of feed(obj)) {
      if (ev.kind === 'result') { for (const c of calls.values()) sayWorker(c); if (pmSay && !String(ev.text).includes(pmSay.trim())) sayPm(); pmSay = ''; slack?.flush(me); continue; }
      if (ev.kind === 'start' || ev.kind === 'limit') continue;
      if (!(ev.kind === 'say' && !ev.id)) sayPm();
      const c = ev.id && calls.get(ev.id);
      if (ev.kind === 'dispatch') {
        calls.set(ev.id, { ts, spoke: false });
        tg?.progress(`▶️ ${nameOf(ev.agent)} 시작 — ${ev.task}`);
        slack?.delegated(th, ev.agent, nameOf(ev.agent), ev.task);
      } else if (ev.kind === 'report' && c) {
        calls.delete(ev.id);
        const mins = Math.max(1, Math.round((ts - c.ts) / 60000)), last = c.say?.text || (c.spoke ? '' : ev.summary);
        tg?.progress(`☑️ ${nameOf(ev.agent)} 끝 (${mins}분)`);
        if (String(last || '').trim()) done.push({ who: nameOf(ev.agent), text: String(last).trim() });
        slack?.returned(th, ev.agent, nameOf(ev.agent), mins, last, ev.id);
      } else if (ev.kind === 'say') {
        if (!ev.id) pmSay = ev.text;
        else if (c) { sayWorker(c); c.spoke = true; c.say = ev; }
        else slack?.said(th, ev.agent, nameOf(ev.agent), ev.text, ev.id);
      } else if (ev.kind === 'tool') {
        sayWorker(c);
        const a = ev.id ? ev.agent : agent;
        slack?.worked(th, ev.id || me, a, ev.id || agent ? nameOf(a) : '', ACT[ev.step] || '실행', `${ev.tool} ${ev.detail || ''}`.trim());
      }
    }
  };
  // <file>.t keeps one timestamp per line, so a restarted server replays lines with the time they were first seen.
  const tails = ['.jsonl', '.err'].map((ext) => ({ file: base + ext, err: ext === '.err', pos: 0, buf: Buffer.alloc(0), k: 0,
    times: existsSync(base + ext + '.t') ? readFileSync(base + ext + '.t', 'utf8').split(/\s+/).filter(Boolean).map(Number) : [] }));
  const pump = () => {
    for (const t of tails) {
      if (!existsSync(t.file)) continue;
      const size = statSync(t.file).size;
      if (size <= t.pos) continue;
      const fd = openSync(t.file, 'r'), chunk = Buffer.alloc(size - t.pos);
      readSync(fd, chunk, 0, chunk.length, t.pos); closeSync(fd);
      t.pos = size;
      t.buf = Buffer.concat([t.buf, chunk]);
      let n;
      while ((n = t.buf.indexOf(10)) >= 0) {   // split on bytes so a UTF-8 char is never cut in half
        const l = t.buf.subarray(0, n).toString('utf8').trim(); t.buf = t.buf.subarray(n + 1);
        if (!l) continue;
        let ts = t.times[t.k++];
        const fresh = ts == null;   // first time this line is seen (not a re-read after a restart)
        if (fresh) { ts = Date.now(); t.times.push(ts); appendFileSync(t.file + '.t', `${ts}\n`); }
        if (t.err) { send({ type: '_office', log: l, _t: ts }); continue; }
        let obj;
        try { obj = JSON.parse(l); } catch { send({ type: '_office', log: l, _t: ts }); continue; }
        send({ ...obj, _t: ts });
        if (fresh) progress(obj, ts);
        if (fresh && obj.type === 'office_answer') { if (pmSay) tg?.progress('💬 ' + pmSay); sayPm(); }   // 팀원이 일하는 동안 PM이 한 답은 바로 보낸다
        if (fresh && obj.type === 'office_steer') answerByComment(th, String(obj.text || ''));   // 실행 중에 전한 댓글도 이 스레드의 '확인'을 닫는다
        // 직원별 토큰은 이 오피스가 띄운 세션만 센다(같은 폴더의 다른 Claude 작업과 섞이지 않게). tools/usage.mjs가 읽는다.
        if (fresh && !agent && obj.type === 'system' && obj.subtype === 'init' && obj.provider !== 'codex' && obj.session_id) appendFileSync(path.join(runDir, 'sessions.txt'), obj.session_id + '\n');
        if (fresh && isResult(obj)) {   // 텔레그램도 한 번만: 최종 보고를 그 보고가 실린 TODO(버튼 포함)와 한 메시지로
          const ids = reportTodo(id, prompt, obj, before, thread ?? id, done), msg = `${obj.is_error ? '⚠️ 최종 보고 (오류)' : '✅ 최종 보고'}\n${String(obj.result || '').trim().slice(0, 600)}`;
          const list = todos().filter((t) => ids.includes(t.id)), fresh = list.filter((t) => !seenTodos?.has(t.id));
          for (const t of list) seenTodos?.add(t.id);
          tg?.report(msg, list, fresh);
          slack?.report(thread ?? id, obj, list, agent);   // 슬랙은 그 스레드에 보고(팀원에게 직접 시킨 일이면 그 팀원 봇이), 이어서 TODO 카드
        }
      }
    }
  };
  runs.set(id, { pid, agent });
  send({ type: '_office', state: 'running', runs: runs.size, prompt, thread, title, from, agent, comments, _t: started });
  const poll = setInterval(() => {
    const live = alive(pid);   // checked before reading, so everything written before exit is read
    pump();
    if (live) return;
    clearInterval(poll);
    if (!runs.has(id)) return;
    runs.delete(id);
    send({ type: '_office', state: busy() ? 'running' : 'idle', runs: runs.size, ended: true });
    for (const ext of RUN_FILES) rmSync(base + ext, { force: true });
    drainComments(th);
  }, 500);
  runs.get(id).poll = poll;
}

// only = run ids to stop (one dashboard thread); none = every run.
function cancel(only) {
  if (!only) threads.discard();
  const ids = [...runs.keys()].filter((id) => !only || only.includes(id));
  for (const id of ids) {
    const c = runs.get(id);
    runs.delete(id);
    if (c?.timer) clearTimeout(c.timer);
    else if (c) {
      clearInterval(c.poll);
      if (process.platform === 'win32') execFile('taskkill', ['/pid', String(c.pid), '/T', '/F']); // shell:true needs a tree kill
      else try { process.kill(-c.pid); } catch {}   // detached: kill the whole group
      for (const ext of RUN_FILES) rmSync(path.join(runDir, id + ext), { force: true });
    }
    broadcast({ type: '_office', _run: id, ended: true, cancelled: true, state: busy() ? 'running' : 'idle', runs: runs.size });
  }
  if (!only) office({ state: 'idle', runs: 0, log: `취소됨 — 작업 ${ids.length}건 모두 중단` });
  return ids.length;
}

const threadInfo = (thread) => threadOf(history, thread);
// Same-thread follow-ups resume the last eligible session; busy threads collect comments.
// member = 댓글에서 멘션한 팀원. 멘션이 없으면 그 스레드를 마지막으로 이어 온 쪽(PM 또는 직접 시킨 팀원)이 받는다.
function comment(thread, text, member, files = [], fromSlack = false) {
  if (!Number.isInteger(thread) || (!text?.trim() && !files.length)) throw new Error('댓글이 비어 있음');
  const th = threadInfo(thread);
  if (!th.prompt) throw new Error('스레드를 찾을 수 없음(기록이 지워졌을 수 있음)');
  if (text.trim() === '/취소') { stopThread(thread); return; }
  const urgent = /^\/(?:긴급|urgent)\s+/i.test(text.trim());
  if (urgent) text = text.trim().replace(/^\/(?:긴급|urgent)\s+/i, '');
  const ups = checkUploads('thread-' + thread + '-' + Date.now(), files);
  saveUploads(ups);
  if (ups.length) text = (text || '').trim() + '\n\n대표 첨부 파일: ' + ups.map((u) => u.rel).join(', ');
  const active = th.ids.some((id) => runs.has(id));
  const latest = threads.state.runs[th.ids.at(-1)];
  const current = latest?.agent === 'pm' ? undefined : latest?.agent;
  const agent = member === '' ? undefined : member || current || undefined;
  if (!urgent && (active || threads.pending(thread).length)) {
    const item = threads.enqueue(thread, agent, text.trim(), fromSlack);
    // 같은 담당이 지금 돌고 있으면 그 실행에 바로 전한다. 받으면 office_steer로 대기에서 빠지고, 못 받으면(Codex나 혼합 팀의 팀원 작업 중, 막 끝남) 끝난 뒤 평소처럼 이어 간다.
    const live = th.ids.find((id) => runs.get(id)?.pid && !runs.get(id).light && runs.get(id).agent === agent);
    if (live != null && threads.pending(thread).every((c) => c.agent === agent)) appendFileSync(path.join(runDir, live + '.in'), JSON.stringify({ id: item.id, text: item.text }) + '\n');
    office({ log: '스레드 ' + thread + ' 댓글 대기', pendingThread: thread });
    if (!active) drainComments(thread);
    return;
  }
  if (urgent && active) {
    threads.enqueue(thread, agent, text.trim(), fromSlack, true);
    if (replay) { cancel(th.ids); drainComments(thread); }
    else for (const id of th.ids) {
      const run = runs.get(id);
      if (!run?.pid || !alive(run.pid)) continue;
      // attach() drains the urgent instruction only after the old writer exits.
      if (process.platform === 'win32') execFile('taskkill', ['/pid', String(run.pid), '/T', '/F']);
      else try { process.kill(-run.pid); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
    return;
  }
  runComment(thread, text.trim(), agent);
}

function runComment(thread, shown, agent, delivery = {}) {
  const th = threadInfo(thread);
  const text = shown + answerByComment(thread, shown);
  const options = { thread, shown, agent, ...delivery };
  if (th.session && agent === (th.agent || undefined) && !staleSession(th)) {
    return startRun(text, { ...options, resume: th.session });
  }
  startRun('대표가 아래 지시의 스레드에 댓글을 달았습니다.\n\n' + threadContext(th) + '\n\n[대표 댓글]\n' + text, options);
}

// Preserve arrival order across different recipients. The run-start receipt
// removes exactly these IDs, including when a detached run reattaches on boot.
function drainComments(thread) {
  const batch = threads.batch(thread);
  if (!batch.length || threadInfo(thread).ids.some((id) => runs.has(id))) return;
  const joined = (items) => items.map((c) => c.text).join('\n\n');
  try {
    runComment(thread, joined(batch), batch[0].agent, {
      comments: batch.map((c) => c.id), slackShown: joined(batch.filter((c) => !c.slack)),
    });
  } catch (err) {
    office({ log: '대기 댓글 실행 실패: ' + err.message });
  }
}

function stopThread(thread) {
  threads.discard(thread);
  cancel(threadInfo(thread).ids);
  office({ closed: thread });
  slack?.closed(thread);
  closeThreadTodos(thread);
}
// 스레드 댓글: 그 스레드의 '확인'은 바로 닫고(대시보드·슬랙 카드에서 내림), 다른 대기 TODO는 열어 둔 채 PM에게 넘긴다(byComment). -> 프롬프트에 덧붙일 글
function answerByComment(thread, text) {
  let all; try { all = todos(); } catch { return ''; }
  const { close, note } = byComment(all.filter((t) => !t.done && todoThread(t, history, all) === thread));
  if (close.length) {
    const day = new Date().toLocaleDateString('sv'), full = `스레드 댓글로 답함: ${text.split('\n')[0].slice(0, 200)}`;
    writeFileSync(todosFile, close.reduce((x, id) => settleTodo(x, id, full, day).text, readFileSync(todosFile, 'utf8')));
    office({ log: `확인 T${close.join(', T')} 닫음 (스레드 댓글로 답함)` });
  }
  return note;
}
// 이어 붙이지 않는 새 세션에 넘기는 스레드 맥락: 원래 지시 + 직전 보고 앞부분(자세한 것은 board/에 있다)
const threadContext = (th) => `[원래 지시]\n${th.prompt}` + (th.last ? `\n\n[이 스레드의 직전 보고(앞부분)]\n${th.last.slice(0, 2000)}` : '');

// 직원 관리: PM 설정 파일과 팀원 머리말. 서버는 파일만 고치고 커밋하지 않는다.
const pmFile = path.join(root, '.claude', 'ai-office.json');
const pmConf = () => readPm(existsSync(pmFile) ? readFileSync(pmFile, 'utf8') : '');
function staff() {
  const profiles = (read) => ({ ...read(), provider: read().provider || 'claude',
    profiles: Object.fromEntries(['claude', 'codex'].map((key) => {
      const { model, effort } = read(key);
      return [key, { model, effort }];
    })) });
  const config = existsSync(pmFile) ? readFileSync(pmFile, 'utf8') : '';
  return [{ id: 'pm', role: 'PM', desc: '대표 지시를 받아 팀원에게 나눠 맡긴다.', ...profiles((key) => readPm(config, key)) },
    ...agents().map((a) => {
      const text = readFileSync(a.file, 'utf8');
      return profiles((key) => readAgent(text, a.name, key));
    })];
}
// change = { id, model, effort, name }; id must be pm or an agent listed in .claude/agents (the file path comes from that listing).
function saveStaff({ id, provider, model, effort, name }) {
  const change = { provider, model, effort, name };
  if (id === 'pm') { mkdirSync(path.dirname(pmFile), { recursive: true }); writeFileSync(pmFile, editPm(existsSync(pmFile) ? readFileSync(pmFile, 'utf8') : '', change)); }
  else {
    const a = agents().find((x) => x.name === id);
    if (!a) throw new Error('없는 직원');
    writeFileSync(a.file, editAgent(readFileSync(a.file, 'utf8'), change));
  }
  office({ log: `직원 관리: ${id} 설정을 바꿈` });
  return staff().find((x) => x.id === id);
}

function agents() {
  const team = officeTeam(root);
  team.delete('pm');
  return [...team.values()].map(({ id, file, title, provider = 'claude', model, effort }) =>
    ({ file, name: id, title, provider, model, effort }));
}

// 한 폴더에 파일이 BOARD_DIR_MAX개 넘으면(영상 프레임·캐시) 목록에서 뺀다: biz-ops board/의 프레임 2만여 장을 15초마다 훑어 /api/board가 5초 걸렸다.
// shortcut: 그 폴더 안의 보고용 파일도 목록에 안 보인다. 보고에 경로로 적힌 파일은 /files/로 그대로 열린다
const BOARD_DIR_MAX = 300;
function listBoard(dir = board) {
  let es; try { es = readdirSync(dir, { withFileTypes: true }); } catch { return []; }   // board/가 아직 없는 새 팀
  if (dir !== board && es.length > BOARD_DIR_MAX) return [];
  return es.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === '.git' ? [] : listBoard(p);
    try { return [{ path: path.relative(root, p).replace(/\\/g, '/'), mtime: statSync(p).mtimeMs }]; } catch { return []; }   // 훑는 사이 지워진 파일
  }).sort((a, b) => b.mtime - a.mtime);
}

const readBoard = (f) => { const p = path.join(board, f); return existsSync(p) ? readFileSync(p, 'utf8') : ''; };
const boardBrief = () => brief({ todos: readBoard('todos.md'), log: readBoard('log.md'), files: listBoard(), now: Date.now() });
// 텔레그램 /brief 답: 사람이 읽을 짧은 글
function briefText() {
  const { open, recent, stale } = boardBrief();
  const types = Object.entries(open.byType).map(([k, n]) => `${k} ${n}`).join(' · ');
  return [
    `📊 현황\n열린 TODO ${open.total}건${types ? ` (${types})` : ''}`,
    recent.length ? `\n최근 7일 로그\n${recent.map((d) => `${d.date}\n${d.items.map((i) => `• ${i}`).join('\n')}`).join('\n')}` : '\n최근 7일 로그 없음',
    stale.length ? `\n3일 넘게 안 바뀐 파일 ${stale.length}개\n${stale.slice(0, 10).join('\n')}${stale.length > 10 ? `\n…외 ${stale.length - 10}개` : ''}` : '',
  ].filter(Boolean).join('\n');
}

// 스레드에 이어 붙는 실행(댓글·TODO 답)에게: 그 스레드에서 대표 답을 기다리는 TODO. 댓글로 답이 됐거나 일이 끝났으면
// 최종 보고에 "처리된 TODO: T12"를 적게 하고, reportTodo가 그 줄로 닫는다(PM 규칙상 todos.md의 기존 TODO는 PM이 고치지 않음).
// 다른 스레드의 열린 TODO도 짧게 싣는다: 대표가 일을 다른 스레드(또는 새 지시)에서 이어 가 처리하면 원래 스레드 TODO가 남았다(biz-ops T595~597).
function threadTodoNote(thread) {
  let all; try { all = todos(); } catch { return ''; }
  const open = all.filter((t) => !t.done), here = thread == null ? [] : open.filter((t) => todoThread(t, history, all) === thread), other = open.filter((t) => !here.includes(t));
  if (!open.length) return '';
  const row = (t, n) => `- T${t.id} [${t.type} · ${t.by}] ${t.desc.split('\n')[0].slice(0, n)}`;
  return (here.length ? '\n\n[이 스레드에서 대표 답을 기다리는 TODO]\n' + here.map((t) => row(t)).join('\n') : '') +
    (other.length ? '\n\n[다른 스레드의 열린 TODO]\n' + other.map((t) => row(t, 80)).join('\n') : '') + '\n' +
    '이번 일로 위 TODO 중 처리됐거나 필요 없어진 것이 있으면(대표가 이미 답했거나 했다고 알림, 팀이 대신 끝냄, 뒤 일로 대체됨, 다른 스레드 것도) 최종 보고 끝에 "처리된 TODO: T12, T13"처럼 적어. 아직 대표 답이 필요한 TODO는 적지 마. todos.md의 그 TODO는 직접 고치지 마(대시보드가 닫는다).' +
    (here.length ? '\n그리고 최종 보고 맨 마지막 줄에 "남은 TODO: T14"처럼 [이 스레드에서 대표 답을 기다리는 TODO] 중 아직 대표 답이 꼭 필요한 것만 적어(없으면 "남은 TODO: 없음"). 대표가 답하지 않고 다른 방향으로 일을 이어 가 의미가 없어진 것은 적지 마. 이 줄에 없는 이 스레드 TODO는 대시보드가 닫는다.' : '');
}

const todoIds = () => { try { return todos().map((t) => t.id); } catch { return []; } };

// 실행이 최종 보고로 끝나면 보고 전문을 board/reports/에 남기고, 그 실행이 올린 TODO에 붙이거나(없으면) '확인'을 올린다(addRunReport).
// 오류로 끝나도 올린다. 취소된 실행은 결과가 없어 올리지 않음. -> 보고가 실린 TODO 번호들
// board/가 없는 폴더(플러그인 저장소에서 리플레이 등)에는 쓰지 않는다.
// done = [{ who, text }] 팀원 결과 보고: PM 보고 아래 '팀원 보고'로 전문을 붙인다(PM 보고는 그것을 되풀이하지 않는다)
function reportTodo(run, prompt, obj, before = [], thread = run, done = []) {
  if (!existsSync(board)) return [];
  try {
    const d = new Date(), day = d.toLocaleDateString('sv'), hm = d.toTimeString().slice(0, 8).replace(/:/g, '');
    const rel = `board/reports/${day}-${hm}-run${run}.md`, text = String(obj.result || '').trim();
    mkdirSync(path.join(board, 'reports'), { recursive: true });
    const ask = String(prompt || '').split('\n')[0].slice(0, 300);
    writeFileSync(path.join(root, rel), `# 최종 보고 · 대시보드 실행 ${run}\n\n- 시각: ${day} ${d.toTimeString().slice(0, 5)}\n- 결과: ${obj.is_error ? '오류' : '완료'}\n- 지시: ${ask}\n\n---\n\n${text}\n${done.map((w) => `\n---\n\n## 팀원 보고 · ${w.who}\n\n${w.text}\n`).join('')}`);
    const r = addRunReport(existsSync(todosFile) ? readFileSync(todosFile, 'utf8') : '', { summary: text, ref: rel, error: !!obj.is_error, before, today: day, resolved: resolvedIds(text), kept: keptIds(text), same: (t, all) => todoThread(t, history, all) === thread });   // 다른 PM 세션도 쓰므로 바로 직전에 읽는다
    if (r.closed.length) office({ log: `앞 보고 확인 T${r.closed.join(', T')} 닫음 (${SUPERSEDED})` });
    if (r.settled.length) office({ log: `T${r.settled.join(', T')} 닫음 (${RESOLVED})` });
    if (r.tidied.length) office({ log: `T${r.tidied.join(', T')} 닫음 (${TIDIED})` });
    writeFileSync(todosFile, r.text);
    office({ log: r.check ? `보고 확인 TODO T${r.ids[0]} 추가` : `보고를 T${r.ids.join(', T')}에 붙임` });
    return r.ids;
  } catch (err) { office({ log: '보고 TODO 추가 실패: ' + err.message }); return []; }
}

// '확인'(보고)을 읽고 넘어간 것으로 보고 "종료 (why)"로 닫는다(다음 실행 없음). 슬랙 카드가 올라간 뒤 슬랙에서 다른 일을 함·같은 스레드에 다음 실행·24시간 지남
function seenChecks(ids, why = '슬랙에서 읽고 넘어감') {
  if (!ids.length) return;
  const today = new Date().toLocaleDateString('sv'), done = [];
  let text = readFileSync(todosFile, 'utf8');
  for (const id of ids) try { text = settleTodo(text, id, `종료 (${why})`, today).text; done.push(id); } catch {}   // 그사이 닫힘
  if (!done.length) return;
  writeFileSync(todosFile, text);
  office({ log: `확인 T${done.join(', T')} 종료 (${why})` });
}
// 대표가 TODO를 지운다(답 없이 닫음, 다음 실행 없음). why = 지운 까닭(todos.md의 답 줄에 남는다)
function dismiss(ids, why) {
  if (!ids.length) return;
  const today = new Date().toLocaleDateString('sv');
  let text = readFileSync(todosFile, 'utf8');
  for (const id of ids) text = dismissTodo(text, id, why, today).text;
  writeFileSync(todosFile, text);
  office({ log: `TODO T${ids.join(', T')} 지움 (${why})` });
}
// 스레드 종료: 그 스레드에서 나온 열린 TODO와, 아직 PM에게 안 넘어간 그 스레드의 답도 함께 닫는다(남으면 60초 뒤 스레드가 다시 열린다)
function closeThreadTodos(thread) {
  const all = todos(), of = (t) => todoThread(t, history, all) === thread;
  pendingAnswers = pendingAnswers.filter((a) => !of(a.todo));
  closedNow.add(thread);   // 주제 판단을 기다리는 그 스레드의 답도 버린다
  dismiss(all.filter((t) => !t.done && of(t)).map((t) => t.id), '스레드 종료');
}

function checkUploads(dir, files) {
  const ups = uploadPlan(dir, files);
  if (ups.reduce((n, u) => n + u.buf.length, 0) > 50e6) throw new Error('첨부는 합쳐서 50MB까지');
  return ups;
}
const saveUploads = (ups) => { for (const u of ups) { mkdirSync(path.dirname(path.join(root, u.rel)), { recursive: true }); writeFileSync(path.join(root, u.rel), u.buf); } };

function submitTodo(id, answer, note, files) {
  const today = new Date().toLocaleDateString('sv');   // 로컬 날짜(UTC면 한국 아침이 전날로 찍힘)
  const ups = checkUploads(`T${id}`, files);
  if (ups.length) note = [note?.trim(), `첨부: ${ups.map((u) => u.rel).join(', ')}`].filter(Boolean).join(' — ');
  const r = answerTodo(readFileSync(todosFile, 'utf8'), id, answer || '', note, today);
  saveUploads(ups);
  writeFileSync(todosFile, r.text);
  const title = r.todo.desc.split('\n')[0];
  if (r.todo.type === '결정' || r.todo.type === '승인') appendFileSync(path.join(board, 'decisions.md'), `${today} — T${id} ${title} — ${r.full} (대시보드)\n`);
  office({ log: `TODO T${id} 처리: ${r.full}` });
  // 토큰(11-06 점검): 답이 몰려 오면 PM 세션 하나로 묶는다. 마지막 답 뒤 60초 동안 새 답이 없으면 시작.
  // shortcut: 대기 중 서버가 재시작되면 묶음이 사라진다(답 자체는 todos.md에 저장됨). 자주 생기면 runDir에 대기 목록을 저장.
  const line = followUp(r.todo, r.full);
  if (!line) { endQuietThread(r.todo); return r.full; }   // 확인 TODO를 '종료'로 닫음: 이어서 할 일 없음
  pendingAnswers.push({ line, todo: r.todo });
  clearTimeout(answerTimer);
  answerTimer = setTimeout(flushAnswers, ANSWER_BATCH_MS);
  return r.full;
}

// 확인을 '종료'로 닫았는데 그 스레드에 열린 TODO도, 도는 실행도 없으면 스레드도 종료로 보인다(스레드 종료 → TODO 닫힘의 반대 방향)
function endQuietThread(todo) {
  const all = todos(), th = todoThread(todo, history, all);
  if (th == null || all.some((t) => !t.done && todoThread(t, history, all) === th) || threadInfo(th).ids.some((id) => runs.has(id))) return;
  office({ closed: th });
  slack?.closed(th);
}

const ANSWER_BATCH_MS = 60e3;
let pendingAnswers = [], answerTimer = null;
function flushAnswers() {
  const list = pendingAnswers; pendingAnswers = [];
  // 스레드 = 작업 하나: 답은 그 TODO를 올린 작업의 스레드에서 이어 간다(작업별로 묶음). 출처를 모르는 답만 새 스레드.
  // 답이 그 스레드 주제와 다른 새 일을 시키면(작은 모델이 판단) 새 스레드로 뗀다. 판단이 실패하면 원래 스레드.
  const groups = new Map();
  for (const a of list) { const th = todoThread(a.todo, history, todos()); groups.set(th, [...(groups.get(th) || []), a.line]); }
  const prompt = (lines) => `${ANSWER_HEAD}\n${lines.join('\n')}\n\n` +
    'board/todos.md와 근거 파일을 확인하고, 이 답들을 반영해 남은 작업을 이어서 진행해. 서로 관계없는 답은 팀원을 동시에 불러 처리해. 대표가 할 일이 새로 생기면 todos.md에 형식대로 추가해.';
  for (const [thread, lines] of groups) {
    if (thread == null) { startRun(prompt(lines)); continue; }
    closedNow.delete(thread);
    judgeTopic(threadInfo(thread).prompt, lines).then((v) => {
      if (closedNow.has(thread)) return;   // 판단하는 사이 대표가 스레드를 종료함
      const fresh = lines.filter((_, i) => v?.fresh.includes(i)), stay = lines.filter((_, i) => !v?.fresh.includes(i));
      if (fresh.length) { startRun(prompt(fresh), { title: v.title || undefined, from: thread }); office({ log: `새 주제라 새 스레드로: ${v.title || fresh.length + '건'}` }); }
      if (!stay.length) return;
      const th = threadInfo(thread), resume = !th.ids.some((id) => runs.has(id)) && !staleSession(th) && th.session || undefined;
      startRun(resume ? prompt(stay) : `${threadContext(th)}\n\n${prompt(stay)}`, { thread, resume, agent: th.agent || undefined });   // 팀원이 맡던 스레드면 그 팀원 세션으로
    });
  }
}
const closedNow = new Set();
// 토큰(11-14 측정): haiku 한 번에 약 $0.002(입력 대부분은 캐시된 시스템 프롬프트). 프로젝트 CLAUDE.md를 싣지 않게 임시 폴더에서 돈다.
function judgeTopic(subject, lines) {
  if (replay || !subject) return Promise.resolve(null);
  return new Promise((done) => {
    const pm = pmConf(), codex = pm.provider === 'codex';
    let cmd, args;
    try {
      const [exe, ...prefix] = executable(pm.provider || 'claude');
      cmd = exe;
      args = codex ? [...prefix, ...cliArgs({ ...pm, tools: 'Read', effort: 'low' }, {}).slice(0, -1), '--ephemeral', '-']
        : [...prefix, '-p', '--model', 'haiku', '--output-format', 'text', '--strict-mcp-config', '--disable-slash-commands'];
    } catch { return done(null); }
    const child = spawn(cmd, args, { cwd: os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill(), 90e3);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.on('error', () => {});
    child.on('close', () => {
      clearTimeout(timer);
      try {
        if (codex) {
          const translate = codexEvents();
          const result = out.trim().split(/\r?\n/).flatMap((line) => translate(JSON.parse(line))).find(isResult);
          out = result && !result.is_error ? result.result : '';
        }
        done(parseVerdict(out, lines.length));
      } catch { done(null); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(judgePrompt(subject, lines));
  });
}

// A new CEO instruction (dashboard or Telegram). files = [{ name, data(base64) }].
function startInstruction(prompt, files = [], agent) {
  if (!prompt?.trim() && !files.length) throw new Error('지시가 비어 있음');   // 첨부만 있어도 됨
  const ups = checkUploads(`run-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`, files);
  saveUploads(ups);
  startRun(((prompt || '').trim() + (ups.length ? `\n\n대표 첨부 파일: ${ups.map((u) => u.rel).join(', ')}` : '')).trim(), { agent });
}

// Only files inside board/ are ever served.
function safeBoard(rel) {
  const p = path.resolve(root, rel);
  return p.startsWith(board + path.sep) && existsSync(p) ? p : null;
}

const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((ok) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch { ok({}); } }); });

// ---------- 대표 텔레그램: 알림 + 답장·지시·첨부 (tools/telegram.mjs) ----------
const tgCfg = replay ? null : telegramConfig(root);
const officeUrl = tgCfg?.url || process.env.OFFICE_URL || `http://127.0.0.1:${port}`;
const tg = tgCfg && createTelegram({
  cfg: tgCfg, url: officeUrl, runDir, todos: () => todos().filter((t) => !t.done),
  brief: briefText,
  status: () => (runs.size ? `작업 ${runs.size}건 진행 중` : '진행 중인 작업 없음') + ` · 열린 TODO ${todos().filter((t) => !t.done).length}건\n${officeUrl}`,
  onRun: (prompt, files) => startInstruction(`${prompt}\n\n(텔레그램으로 받은 지시)`, files),
  onAnswer: (id, answer, note, files) => submitTodo(id, answer, note, files),
  onCancel: () => { const n = runs.size; cancel(); return n; },
});
// ---------- 대표 슬랙: 오피스 채널에 스레드 그대로 + 지시·댓글·TODO 답 받기 (tools/slack.mjs) ----------
// 토큰 파일이 커밋되지 않게: 이 기능 전에 init한 프로젝트의 .gitignore에도 넣는다(PM은 git add를 할 수 있다).
const gi = path.join(root, '.gitignore');
if (existsSync(path.join(root, '.office-slack.env')) && !(existsSync(gi) ? readFileSync(gi, 'utf8') : '').split(/\r?\n/).includes('.office-slack.env')) {
  const have = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
  appendFileSync(gi, (have && !have.endsWith('\n') ? '\n' : '') + '.office-slack.env\n');
}
const slackCfg = slackConfig(root);
if (slackCfg) try { const { missing } = writeApps(root, slackCfg.bots); if (missing.length) console.log(`슬랙: 봇이 없는 팀원 ${missing.join(', ')} — node tools/slack.mjs apps 참고`); } catch {}   // 새 팀원도 매니페스트가 생긴다
const slack = slackCfg && createSlack({
  cfg: slackCfg, runDir, root, todos: () => todos().filter((t) => !t.done), allTodos: todos, threadPrompt: (th) => threadInfo(th).prompt,
  onRun: (prompt, member, files) => startInstruction(`${prompt}\n\n(슬랙으로 받은 지시${member ? '. 대표가 PM을 거치지 않고 너에게 직접 시킨 일이다. 네 역할 밖의 일은 하지 말고 최종 보고에 "PM에게 넘길 일"로 적는다' : ''})`, files, member),
  onComment: (thread, text, member, files) => comment(thread, text, member, files, true),
  agents: () => agents().map((a) => a.name),
  onAnswer: (id, answer, note, files) => submitTodo(id, answer, note, files),
  onSeen: seenChecks,
});
// New open TODOs (by id) since the server started. Existing ones at boot are not re-announced.
let seenTodos = null, openKey = null;
function checkTodos() {
  let open;
  try { seenChecks(staleChecks(todos()), '24시간 지남'); open = todos().filter((t) => !t.done); } catch { return; }
  const key = open.map((t) => t.id).join();
  if (openKey != null && key !== openKey) office({ todos: true });   // 슬랙·텔레그램 답, PM이 올린 TODO도 대시보드가 바로 다시 받게
  openKey = key;
  const fresh = seenTodos ? open.filter((t) => !seenTodos.has(t.id)) : [];
  seenTodos = new Set([...(seenTodos || []), ...open.map((t) => t.id)]);
  for (const t of fresh) tg?.notifyTodo(t);
  if (!slack) return;
  const all = todos();
  slack.board(all);
  for (const t of fresh) slack.notifyTodo(t, todoThread(t, history, all));
  for (const id of slack.openTodos()) {   // 대시보드·텔레그램에서 답한 TODO의 슬랙 카드도 닫는다
    if (open.some((t) => t.id === id)) continue;
    const t = all.findLast((x) => x.id === id);
    if (t) slack.todoDone(t);
  }
}
checkTodos();
setInterval(checkTodos, 5000);
console.log(tg ? '텔레그램: 오피스 봇으로 알림 + 답장·지시 받기' : '텔레그램: 꺼짐 (.office-telegram.env에 오피스 전용 봇 토큰 필요)');
console.log(slack ? '슬랙: 연결 중…' : '슬랙: 꺼짐 (.office-slack.env 필요, README의 슬랙 연동 참고)');

// Re-attach to runs that kept going while this server was down (finished ones are read to the end, then closed).
for (const meta of reattach) attach(meta);
const retryComments = () => { for (const thread of new Set(threads.state.pending.map((e) => e.thread))) drainComments(thread); };
retryComments();
setInterval(retryComments, 5000);

// 대시보드의 재시작 버튼: 포트를 비우고 종료 코드 75로 끝나면 감독 프로세스가 (플러그인 tools/를 맞춘 뒤) 다시 띄운다.
// 실행 중인 claude는 분리된 프로세스라 계속 돌고, 새 서버가 부팅 때 다시 붙는다.
function restart() {
  server.close(() => process.exit(RESTART));
  server.closeAllConnections();   // SSE 연결이 남아 있으면 close가 끝나지 않는다
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/' || p === '/map.mjs') {
      res.writeHead(200, { 'content-type': p === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' });
      if (p !== '/') return res.end(readFileSync(path.join(here, 'map.mjs')));
      // 탭 제목에 프로젝트 폴더 이름을 넣어 여러 팀 대시보드를 구분한다.
      const team = path.basename(root).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
      return res.end(readFileSync(path.join(here, 'office.html'), 'utf8').replace('<title>AI 오피스</title>', `<title>AI 오피스 · ${team}</title>`));
    }
    // 3D 캐릭터·소품 모델(tools/chars/*.glb). 이름은 영문·숫자·-만
    const glb = /^\/chars\/([a-z0-9-]+)\.glb$/.exec(p);
    if (glb) {
      const f = path.join(here, 'chars', glb[1] + '.glb');
      if (!existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'model/gltf-binary', 'cache-control': 'no-cache' });
      return res.end(readFileSync(f));
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const recent = tail(history, SEND_LINES, keep);   // shortcut: 새 화면에는 최근 3000줄만. 더 옛날 대화가 필요해지면 위로 스크롤할 때 더 받기
      res.write(`data: ${JSON.stringify({ type: '_office', history: recent.length })}\n\n`);
      for (const l of recent) res.write(`data: ${JSON.stringify({ ...JSON.parse(l), _history: true })}\n\n`);
      // 기록 끝에 지금 상태: 기록 속 옛 실행(서버가 꺼진 사이 사라진 것 포함)은 화면에서 끝난 것으로 정리된다
      res.write(`data: ${JSON.stringify({ type: '_office', state: busy() ? 'running' : 'idle', runs: runs.size, live: [...runs.keys()], _history: true })}\n\n`);
      clients.add(res);
      return req.on('close', () => clients.delete(res));
    }
    if (p === '/api/thread-usage') {
      const thread = Number(url.searchParams.get('thread'));
      const records = Object.entries(threads.state.runs).filter(([, r]) => r.thread === thread);
      const live = records.some(([id]) => runs.has(Number(id)));
      return json(res, 200, { usage: threadUsage(root, records.map(([, r]) => r), Date.now(), live), pending: threads.pending(thread).length });
    }
    if (p === '/api/usage') return json(res, 200, usage(root, new Date(), Object.values(threads.state.runs)));
    if (p === '/api/brief') return json(res, 200, boardBrief());
    if (p === '/api/agents') return json(res, 200, agents().map(({ file, ...a }) => a));
    if (p === '/api/staff' && req.method === 'GET') return json(res, 200, staff());
    if (p === '/api/board') { const all = todos(); return json(res, 200, { files: listBoard(), todos: all.map((t) => (t.done ? t : { ...t, thread: todoThread(t, history, all) })), runs: runs.size }); }
    if (p === '/api/file') {
      const f = safeBoard(url.searchParams.get('path') || '');
      if (!f) return json(res, 404, { error: 'not found' });
      const img = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[path.extname(f).toLowerCase()];
      res.writeHead(200, { 'content-type': img || 'text/plain; charset=utf-8' });
      return res.end(readFileSync(f));
    }
    if (p.startsWith('/files/')) {   // 결과물 미리보기 (tools/files.mjs가 허용한 것만)
      let rel; try { rel = decodeURIComponent(p.slice(7)); } catch { return json(res, 400, { error: 'bad path' }); }
      const m = mediaFile(root, rel);
      if (!m) return json(res, 404, { error: 'not found' });
      const size = statSync(m.file).size, range = byteRange(req.headers.range, size);
      const h = { 'content-type': m.type, 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes', 'cache-control': 'no-cache' };
      // HTML·SVG scripts run in an opaque origin, so they cannot read the dashboard API as this origin.
      if (/html|svg/.test(m.type)) h['content-security-policy'] = 'sandbox allow-scripts';
      if (/^application\/(?!pdf)|csv/.test(m.type)) h['content-disposition'] = 'attachment';   // apk·zip·표: 열지 않고 내려받기
      if (range === false) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
      res.writeHead(range ? 206 : 200, { ...h, 'content-length': range ? range.end - range.start + 1 : size, ...(range && { 'content-range': `bytes ${range.start}-${range.end}/${size}` }) });
      return req.method === 'HEAD' ? res.end() : createReadStream(m.file, range || {}).pipe(res);
    }
    // Sandboxed /files/ pages and other sites send cross-site requests; only the dashboard itself may POST.
    if (req.method === 'POST' && (req.headers['sec-fetch-site'] || 'same-origin') !== 'same-origin') return json(res, 403, { error: 'forbidden' });
    if (req.method === 'POST' && p === '/api/run') {
      const { prompt, files } = await body(req);
      try { startInstruction(prompt, Array.isArray(files) ? files : []); } catch (err) { return json(res, 400, { error: err.message }); }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/restart') { json(res, 200, { ok: true }); return setTimeout(restart, 100); }
    if (req.method === 'POST' && p === '/api/cancel') {
      const { thread } = await body(req);
      if (thread == null) { cancel(); return json(res, 200, { ok: true }); }
      if (!Number.isInteger(thread)) return json(res, 400, { error: 'thread' });
      stopThread(thread);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/reopen') {   // 종료한 스레드 다시 열기: 표시만 바꾼다(지운 TODO는 그대로). 댓글을 달면 PM이 이어 간다
      const { thread } = await body(req);
      if (!Number.isInteger(thread)) return json(res, 400, { error: 'thread' });
      office({ reopened: thread });
      slack?.reopened(thread);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/comment') {
      const { thread, text, files } = await body(req);
      try { comment(thread, String(text ?? ''), undefined, Array.isArray(files) ? files : []); } catch (err) { return json(res, 400, { error: err.message }); }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/staff') {
      const b = await body(req), str = (v) => (v === undefined ? undefined : String(v));
      try { return json(res, 200, saveStaff({ id: String(b.id || ''), provider: str(b.provider), model: str(b.model), effort: str(b.effort), name: str(b.name) })); } catch (err) { return json(res, 400, { error: err.message }); }
    }
    if (req.method === 'POST' && p === '/api/todo') {
      const { id, answer, note, files, dismiss: drop } = await body(req);
      if (drop) { try { dismiss([Number(id)], '대표가 지움'); } catch (err) { return json(res, 400, { error: err.message }); } return json(res, 200, { ok: true }); }
      try { submitTodo(Number(id), String(answer ?? ''), String(note ?? ''), Array.isArray(files) ? files : []); } catch (err) { return json(res, 400, { error: err.message }); }
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: err.message });
  }
}).on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `${port}번 포트는 이미 사용 중입니다. --port로 다른 번호를 주세요.` : e); process.exit(1); })
  .listen(port, '127.0.0.1', () => console.log(`AI 오피스: http://127.0.0.1:${port}${replay ? '  (리플레이 모드)' : ''}`));
