// .office-runs/history.jsonl — every line the dashboard broadcast, so 대화 내역·보고함·히스토리 카드 survive a server restart.
// Pure helpers; tools/office.mjs does the file reads and writes.

export const KEEP_DAYS = 7, KEEP_LINES = 5000, SEND_LINES = 3000;

// 팀원 도구 결과의 스크린샷(base64)·생각 서명은 화면에 안 쓰는데 한 줄이 수백 KB라, 기록·전송 전에 비운다(기록 52MB → 새 화면이 멈춤)
export const slimLine = (l) => /"(base64|signature)"/.test(l) ? l.replace(/"(data|base64|signature)":"[A-Za-z0-9+/=]{200,}"/g, '"$1":""') : l;

// 화면·스레드 계산이 안 읽는 줄: 팀원(하위 에이전트)의 도구 결과 원문, 진행 표시·훅·생각 토큰 알림. 실시간으로는 보내되 기록에는 안 남긴다
// (biz-ops 2026-11-24 기록 29MB 중 15MB가 이것. map.mjs는 하위 에이전트의 user 줄과 이 system 줄들을 안 본다)
const NOISE = new Set(['ui_status', 'task_progress', 'task_started', 'hook_response', 'hook_started', 'thinking_tokens']);
export const noise = (o) => (o.type === 'user' && !!o.parent_tool_use_id) || o.type === 'tool_progress' || (o.type === 'system' && NOISE.has(o.subtype));

// File text -> lines to keep: parseable, not noise, newer than `days`, not from a run in `drop` (runs re-attached on boot re-send
// all their lines, so their old copies go), at most `max` (newest kept). Lines of runs in `keep` stay however old.
export function loadLog(text, { now = Date.now(), days = KEEP_DAYS, max = KEEP_LINES, drop = new Set(), keep = new Set() } = {}) {
  const since = now - days * 864e5, out = [];
  for (const l of String(text || '').split('\n')) {
    if (!l.trim()) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (noise(o) || drop.has(o._run) || !(o._t >= since || (o._t != null && keep.has(o._run)))) continue;
    out.push(slimLine(l.trim()));
  }
  return tail(out, max, keep);
}
// 최근 n줄 + keep에 든 실행의 줄(오래돼도) + 스레드 뼈대 줄(지시·종료·다시 열기). 뼈대가 잘리면 그 스레드에 이어 붙은 일이 목록에서 사라진다
const info = (l) => { try { return JSON.parse(l); } catch { return {}; } };
const frame = (o) => o.type === '_office' && (o.prompt != null || o.closed != null || o.reopened != null);
export const tail = (lines, n, keep = new Set()) => lines.length <= n ? lines : lines.filter((l, i) => {
  if (i >= lines.length - n) return true;
  if (!keep.size && !l.includes('"_office"')) return false;   // 큰 줄을 매번 JSON.parse하지 않게
  const o = info(l); return keep.has(o._run) || frame(o);
});

// 보관은 기간이 아니라 스레드 단위로: 열린 TODO가 걸린 스레드의 실행 번호들(그 스레드를 연 실행 + 거기 붙은 실행)
export function keepRuns(lines, todos) {
  const threads = new Set(todos.filter((t) => !t.done).map((t) => todoThread(t, lines, todos)).filter((x) => x != null)), out = new Set();
  for (const l of lines) {
    if (!l.includes('"_office"')) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (o.type === '_office' && o.prompt && (threads.has(o._run) || threads.has(o.thread))) out.add(o._run);
  }
  return out;
}

// Highest run id seen, so new runs never reuse an id that old lines (and history cards) are grouped by.
export const lastRun = (lines) => lines.reduce((n, l) => { try { return Math.max(n, Number(JSON.parse(l)._run) || 0); } catch { return n; } }, 0);

// 대표가 TODO에 답해 시작한 실행은 새 스레드가 아니라 그 TODO를 올린 작업의 스레드에 붙는다.
// TODO를 올린 실행 = 그 TODO의 보고·근거 줄(board/reports/…-run<N>.md). 없으면 "(T200 후속)"의 T200을 따라간다. 못 찾으면 null.
export function todoThread(todo, lines, todos = [], seen = new Set()) {
  if (!todo || seen.has(todo.id)) return null;
  seen.add(todo.id);
  let run = Number(/-run(\d+)\.md$/.exec(todo.refs?.find((r) => /-run\d+\.md$/.test(r)) || '')?.[1]);
  // 실행 중에 올라온 TODO: 그 머리줄("### T212 · 승인")을 처음 쓴 실행
  const head = new RegExp(`### T${todo.id} · (결정|승인|입력|실행|확인)`);
  if (!run) for (const l of lines) {
    if (!l.includes(`### T${todo.id} `)) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (o.type === 'assistant' && o._run && o.message?.content?.some((c) => c.type === 'tool_use' && head.test(JSON.stringify(c.input)))) { run = o._run; break; }
  }
  if (run) for (const l of lines) {
    if (!l.includes('"_office"')) continue;   // 2만 줄을 다 JSON.parse하면 TODO 하나에 0.1초 → /api/board가 서버를 3초씩 멈췄다
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (o.type === '_office' && o.prompt && o._run === run) return o.thread ?? run;
  }
  const up = Number(/^\(T(\d+) 후속\)/.exec(todo.desc || '')?.[1]);
  return up ? todoThread(todos.find((t) => t.id === up), lines, todos, seen) : null;
}
export const ANSWER_HEAD = '대표가 TODO에 답했습니다:';
// 이 규칙 전에 남은 기록: TODO 답 실행을 원래 작업 스레드로 옮기고, 옮겨진 실행에 달린 댓글 실행도 따라 옮긴다.
// 순서대로 고쳐 나가므로 이어진 답도 따라간다.
export function linkAnswers(lines, todos) {
  const out = [...lines], moved = new Map();   // 옮긴 실행 -> 새 스레드
  out.forEach((l, i) => {
    let o; try { o = JSON.parse(l); } catch { return; }
    if (o.type !== '_office' || !o.prompt) return;
    if (o.thread != null) { if (moved.has(o.thread)) { out[i] = JSON.stringify({ ...o, thread: moved.get(o.thread) }); moved.set(o._run, moved.get(o.thread)); } return; }
    if (!String(o.prompt).startsWith(ANSWER_HEAD) || o.from != null) return;   // from: 새 주제라 일부러 뗀 실행
    for (const [, id] of o.prompt.matchAll(/^- T(\d+) /gm)) {
      const th = todoThread(todos.find((t) => t.id === Number(id)), out.slice(0, i), todos);
      if (th != null && th !== o._run) { out[i] = JSON.stringify({ ...o, thread: th }); moved.set(o._run, th); return; }
    }
  });
  return out;
}

// A dashboard thread = a CEO instruction's run plus the runs started by comments on it. Read back from the event log.
// ctx = tokens the thread's main session sent on its last turn, since = when that session started, last = newest final report.
export function threadInfo(lines, thread) {
  const ids = new Set([thread]);
  let prompt = '', session = null, agent = null, ctx = 0, since = 0, last = '';
  const runAgent = {};
  let provider;
  for (const l of lines) {
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (o.type === '_office' && o.state === 'running' && o.prompt) runAgent[o._run] = o.agent || null;
    if (o.type === '_office' && o.prompt && (o._run === thread || o.thread === thread) && !prompt) prompt = o.prompt;   // 연 지시가 잘렸으면 남은 가장 이른 실행
    if (o.type === '_office' && o.prompt && o.thread === thread) ids.add(o._run);
    if (!ids.has(o._run) || o.parent_tool_use_id) continue;
    if (o.type === 'system' && o.subtype === 'init') {
      if (o.session_id !== session) { since = o._t || 0; ctx = 0; }
      provider = o.provider;
      session = o.session_id; agent = runAgent[o._run] || null;
    }
    const u = o.type === 'assistant' && o.message?.usage;
    if (u) ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (o.type === 'result' && o.result) last = String(o.result);
  }
  // The session id goes on the command line (shell on Windows), so only a plain UUID passes.
  return { ids: [...ids], ...(provider ? { provider } : {}), prompt, agent, ctx, since, last, session: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session || '') ? session : null };
}

// 스레드 세션을 계속 --resume하면 댓글마다 큰 문맥을 통째로 다시 읽는다(biz-ops 2026-11-18 점검: 60턴 넘는 PM 세션 4개가 PM 토큰의 41%).
// 문맥이 크거나 오래된 세션은 이어 붙이지 않고 원래 지시·직전 보고만 넘긴 새 세션으로 시작한다.
export const SESSION_MAX_CTX = 150e3, SESSION_MAX_AGE = 24 * 3600e3;
export const staleSession = (th, now = Date.now()) => th.ctx > SESSION_MAX_CTX || (th.since > 0 && now - th.since > SESSION_MAX_AGE);
