/**
 * host 侧工作状态联动核心（自包含，不 import src/shared —— DSH 单文件加载约束）。
 *
 * 职责：监听 DSH `session/event`，把会话事件压缩成"当前活动工作状态"，由 index.ts
 * 写进 S 的 sections.workStatus，浏览器/桌面统一轮询 /state 后按 counter 变化渲染。
 * 只做聚合与去重：状态无变化不产生新输出（签名比对防刷屏）；不调用任何模型。
 *
 * 本文件同时承载**按会话聚合 + 展示快照**（WorkStatusStore）：state、sessionName、kind 与
 * 任务详情文案 task 都挂在会话条目上，展示时永远取同一个会话，不会出现"A 的状态配 B 的文案"。
 *
 * 档位与 animations.events.workStatus 数组索引严格一致（顺序勿在中间插入）：
 *   0 thinking / 1 working / 2 result / 3 waiting / 4 success / 5 error /
 *   6 compacting / 7 subagent
 */

/** 工作状态档位（数组索引 = events.workStatus 档位） */
export type HostWorkStatusState =
  'thinking' | 'working' | 'result' | 'waiting' | 'success' | 'error' | 'compacting' | 'subagent';

/**
 * turn/end reason.kind → 状态：
 *   completed → success、错误系（error/max-tokens/timeout）→ error、blocked → waiting（回合被阻塞，等用户确认）；
 *   其余（aborted 等）→ null＝该会话回合已结束，由调用方清理会话回空闲——绝不残留上一档
 *   （否则回合被打断后会永远卡在 working，即当年"这一步正在进行中哦"挂死的根因）。
 */
function turnEndState(kind: string): HostWorkStatusState | null {
  if (kind === 'completed') return 'success';
  if (kind === 'error' || kind === 'max-tokens' || kind === 'timeout') return 'error';
  if (kind === 'blocked') return 'waiting';
  return null;
}

/** ask_user_question 工具名：模型在等用户选择题答复 → 归为 waiting（等待确认）而非普通工作 */
const USER_QUESTION_TOOL = 'ask_user_question';

/** 从会话事件压缩出工作状态；无变化/不关心返回 null。 */
export function reduceWorkStatus(event: {
  type?: string;
  data?: Record<string, unknown> & { reason?: { kind?: string } };
}): HostWorkStatusState | null {
  switch (event?.type) {
    case 'turn/start':
    case 'step/start':
      return 'thinking';
    case 'tool/call': {
      // 问用户问题的工具（选择题弹窗）＝ 等用户答复，不是普通干活
      const toolName = String(event?.data?.name ?? '');
      if (toolName === USER_QUESTION_TOOL) return 'waiting';
      if (toolName === 'subagent' || toolName === 'subagent_fork' || toolName.startsWith('subagent/')) {
        return 'subagent';
      }
      return 'working';
    }
    case 'tool/result':
      return 'result';
    case 'approval/asked':
      return 'waiting';
    case 'compaction/start':
      return 'compacting';
    case 'turn/end': {
      // completed→success、错误系→error、blocked→waiting；其余（aborted 等）→null＝清该会话回空闲
      return turnEndState(String(event?.data?.reason?.kind ?? ''));
    }
    default:
      return null; // todo/write 等：不切动画（详情文案由调用方另行处理）
  }
}

/**
 * 任务详情文案长度上限（按**码点**计，超出截断加省略号）：气泡最大宽度只有 0.5×宠物宽
 * （默认 size 462 时约 231px、字号 21px ≈ 一行 11 个汉字），而 todo 原文动辄几十字，不截断会把
 * 气泡撑成好几行、盖住宠物。截断放在 host 这一处，浏览器与桌面两端天然一致（issue #59）。
 */
export const TASK_TEXT_MAX = 40;
/** 会话显示名上限（防止异常/超长标题撑爆气泡与协议） */
export const SESSION_NAME_MAX = 80;
/** sessionId 上限：DSH session id 是 UUID，留足冗余但拒绝无限长输入 */
export const SESSION_ID_MAX = 256;

/**
 * todo/write 的 in_progress/pending 项文本 → 任务详情；null = 无（清单已全部完成）。
 *
 * 取**最后一个** in_progress（最近开始的那一步），而不是第一个：agent 常把新步骤标成 in_progress
 * 却忘了把上一步标 completed，取第一个就会永远停在最早那步——issue #59 场景 1（分阶段任务文案
 * 不随进度变化）的成因。没有进行中的项时回落到第一个 pending（= 下一步要做的）。
 */
export function currentTaskFromTodo(event: {
  data?: { todos?: Array<{ status?: string; content?: string }> };
}): string | null {
  const todos = Array.isArray(event?.data?.todos) ? event.data.todos : [];
  let current: { status?: string; content?: string } | undefined;
  for (const t of todos) {
    if (t?.status === 'in_progress') current = t;
  }
  if (!current) current = todos.find((t) => t?.status === 'pending');
  const content = String(current?.content ?? '').trim();
  if (!content) return null;
  // 按码点切，避免把代理对（emoji 等）截成半个字符
  const points = Array.from(content);
  return points.length > TASK_TEXT_MAX ? `${points.slice(0, TASK_TEXT_MAX).join('')}…` : content;
}

/** 会话名/会话 id 的展示兜底：取前 8 位。 */
export function fallbackSessionName(sessionId: string): string {
  const id = String(sessionId ?? '').trim();
  return id === '' ? 'unknown' : id.slice(0, 8);
}

/** 截断任意文本（会话名、审批理由等），保持码点安全。 */
export function truncateText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join('')}…` : text;
}

/** 工作状态快照（/state 里 sections.workStatus 的 data）：state 为主状态；task 为会话详情（可 null） */
export interface WorkStatusSnapshot {
  state: HostWorkStatusState | null; // null = 尚无会话活动（空闲）
  task: string | null; // 当前会话的任务详情（todo/write 提供，可 null）
  ts: number; // 最近一次展示内容变化的时间戳
  sessionId?: string | null; // 当前展示会话（多会话聚合后）
  sessionName?: string | null; // 当前展示会话的显示名
  kind?: string | null; // 可选的来源/细节分类（approval/tool-error/compaction/subagent）
}

/** 每会话聚合条目：状态、会话名、来源分类、任务详情，以及同优先级竞争用的时间/序号。 */
export interface SessionWorkEntry {
  sessionId?: string;
  state: HostWorkStatusState;
  seq: number;
  task: string | null;
  sessionName?: string | null;
  kind?: string | null;
  updatedAt?: number;
}

/** 展示优先级：waiting > error > compacting > subagent > working > thinking > result > success
 *  （进行中档位永远压过终态；终态只负责短时播一段结束动画） */
export const WORK_STATUS_PRIORITY: Record<HostWorkStatusState, number> = {
  waiting: 100,
  error: 90,
  compacting: 80,
  subagent: 70,
  working: 60,
  thinking: 50,
  result: 40,
  success: 30,
};

/** 展示用条目：所有会话里优先级最高者（同优先级取 updatedAt 更新者，再以 seq 决胜）。 */
export function pickDisplayed(entries: Iterable<SessionWorkEntry>): SessionWorkEntry | undefined {
  let best: SessionWorkEntry | undefined;
  for (const entry of entries) {
    if (!best) {
      best = entry;
      continue;
    }
    const priority = WORK_STATUS_PRIORITY[entry.state];
    const bestPriority = WORK_STATUS_PRIORITY[best.state];
    if (priority > bestPriority) {
      best = entry;
      continue;
    }
    if (priority !== bestPriority) continue;
    const updatedAt = entry.updatedAt ?? 0;
    const bestUpdatedAt = best.updatedAt ?? 0;
    if (updatedAt > bestUpdatedAt || (updatedAt === bestUpdatedAt && entry.seq > best.seq)) {
      best = entry;
    }
  }
  return best;
}

/**
 * 工作状态聚合（纯逻辑，可单测）：按会话维护 state/task/sessionName/kind，对外只暴露一个展示快照。
 *
 * task、sessionName 与 state 挂在同一个会话条目上：展示时三者永远来自同一个 best session，
 * 不会跨会话串台；条目被清后文案也随之消失。
 */
export class WorkStatusStore {
  // 类字段一律 `declare` + 构造器赋值（与宿主其他类同一约定）：避免类字段降级引入
  // @oxc-project/runtime 的外部依赖。
  declare private readonly sessions: Map<string, SessionWorkEntry>;
  declare private readonly snap: WorkStatusSnapshot;

  constructor() {
    this.sessions = new Map();
    this.snap = { state: null, task: null, ts: 0, sessionId: null, sessionName: null, kind: null };
  }

  /** 该会话当前是否有活动条目（决定 todo/write 是否还值得更新它的文案） */
  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** 该会话当前档位（无条目 / 已清 → undefined） */
  stateOf(sessionId: string): HostWorkStatusState | undefined {
    return this.sessions.get(sessionId)?.state;
  }

  /**
   * 写会话状态（保留该会话已有的 task/sessionName/kind，除非显式传入）。
   * 同状态同 seq 且会话元信息没变 → 无变化返回 false（防刷屏）。
   */
  setState(
    sessionId: string,
    state: HostWorkStatusState,
    seq = 0,
    sessionName: string | null = null,
    kind: string | null = null,
  ): boolean {
    const prev = this.sessions.get(sessionId);
    const nextName = sessionName ?? prev?.sessionName ?? null;
    const nextKind = kind ?? prev?.kind ?? null;
    if (prev?.state === state && prev.seq >= seq && prev.sessionName === nextName && prev.kind === nextKind) {
      return false;
    }
    this.sessions.set(sessionId, {
      sessionId,
      state,
      seq,
      task: prev?.task ?? null,
      sessionName: nextName,
      kind: nextKind,
      updatedAt: Date.now(),
    });
    this.refresh();
    return true;
  }

  /** 更新会话显示名（标题变化时调用）；会话不存在 → 忽略。 */
  setSessionName(sessionId: string, sessionName: string | null): boolean {
    const prev = this.sessions.get(sessionId);
    if (!prev || prev.sessionName === sessionName) return false;
    this.sessions.set(sessionId, { ...prev, sessionName, updatedAt: Date.now() });
    this.refresh();
    return true;
  }

  /**
   * 写**终态**（success / error）——终态是**排他**的：先扫掉别处遗留的终态，再写自己。
   *
   * 终态的语义是「刚刚结束了什么」，同一时刻只应有一个；谁最后结束，谁就是该展示的那个。
   */
  setTerminal(
    sessionId: string,
    state: 'success' | 'error',
    seq = 0,
    sessionName: string | null = null,
    kind: string | null = null,
  ): boolean {
    const cleared = this.clearTerminal(sessionId);
    const changed = this.setState(sessionId, state, seq, sessionName, kind);
    return cleared || changed;
  }

  /** 写该会话的任务详情（null = 清空）；会话无活动条目 → 不动（它不会被展示） */
  setTask(sessionId: string, task: string | null): boolean {
    const prev = this.sessions.get(sessionId);
    if (!prev || prev.task === task) return false;
    this.sessions.set(sessionId, { ...prev, task, updatedAt: Date.now() });
    this.refresh();
    return true;
  }

  /** 清掉**所有终态**条目（success / error），可排除一个会话。 */
  clearTerminal(exceptId?: string): boolean {
    let changed = false;
    for (const [id, entry] of [...this.sessions]) {
      if (id === exceptId) continue;
      if (entry.state !== 'success' && entry.state !== 'error') continue;
      this.sessions.delete(id);
      changed = true;
    }
    if (changed) this.refresh();
    return changed;
  }

  /** 清掉某会话（回合结束 / 终态过期 / TTL 到期）：它的 task/sessionName 一并消失。 */
  clear(sessionId: string): boolean {
    if (!this.sessions.delete(sessionId)) return false;
    this.refresh();
    return true;
  }

  /** 清掉全部会话（插件 dispose / 外部状态灯全清）。 */
  clearAll(): boolean {
    if (this.sessions.size === 0) return false;
    this.sessions.clear();
    this.refresh();
    return true;
  }

  /** 展示快照（对象引用稳定，供 /state 直接序列化） */
  snapshot(): WorkStatusSnapshot {
    return this.snap;
  }

  /** 重算展示：state/task/sessionId/sessionName/kind 任一变化才更新 ts。 */
  private refresh(): void {
    const best = pickDisplayed(this.sessions.values());
    const nextState = best?.state ?? null;
    const nextTask = best?.task ?? null;
    const nextSessionId = best?.sessionId ?? null;
    const nextSessionName = best?.sessionName ?? null;
    const nextKind = best?.kind ?? null;
    if (
      nextState === this.snap.state &&
      nextTask === this.snap.task &&
      nextSessionId === (this.snap.sessionId ?? null) &&
      nextSessionName === (this.snap.sessionName ?? null) &&
      nextKind === (this.snap.kind ?? null)
    ) {
      return;
    }
    this.snap.state = nextState;
    this.snap.task = nextTask;
    this.snap.sessionId = nextSessionId;
    this.snap.sessionName = nextSessionName;
    this.snap.kind = nextKind;
    this.snap.ts = Date.now();
  }
}

// ---------- 外部状态灯（POST /work-status）----------
//
// 离开 DSH 之后，事件源从 DSH 会话换成了 HTTP，但落到同一份 WorkStatusStore → 同一套动画与
// 气泡文案。新增 sessionId/sessionName 后，多会话桥接与旧脚本可以共存。

/** 外部状态灯的默认会话 id（与对话会话分开：两者可以同时活跃，按优先级聚合） */
export const EXTERNAL_STATUS_SESSION = 'dsh-pet-ng-external';

/**
 * 默认存活时间（秒）：调用方忘了清（脚本崩了、CI 被取消）时，宠物不会永远卡在「干活」里。
 * 15 分钟覆盖绝大多数单步任务；更长的任务显式传 ttlSec 即可。
 */
export const EXTERNAL_STATUS_DEFAULT_TTL_SEC = 900;

/** 上限（秒）：一天。再长就失去了"自动清"的意义，直接拒绝更诚实。 */
export const EXTERNAL_STATUS_MAX_TTL_SEC = 86400;

/** 外部状态灯的一次写入（已校验） */
export interface ExternalWorkStatusInput {
  /** null/缺省 = 兼容旧客户端，落到 EXTERNAL_STATUS_SESSION */
  sessionId: string | null;
  /** 会话显示名；null = 由接收端用 sessionId 前 8 位兜底 */
  sessionName: string | null;
  /** null = 清空（只清 sessionId 指定的会话） */
  state: HostWorkStatusState | null;
  /** 气泡文案（覆盖档位文案）；null = 用配置里的档位文案 */
  text: string | null;
  /** 自动清空时间（秒）；0 = 不自动清 */
  ttlSec: number;
}

/** 校验结果：ok=false 时 message 直接回给调用方（不吞错） */
export type ExternalWorkStatusParse = { ok: true; value: ExternalWorkStatusInput } | { ok: false; message: string };

/** 接收端认可的 8 个档位（新增状态只追加到末尾，旧索引语义不变） */
const EXTERNAL_STATES: readonly HostWorkStatusState[] = [
  'thinking',
  'working',
  'result',
  'waiting',
  'success',
  'error',
  'compacting',
  'subagent',
];

/** 校验 `POST /work-status` 的请求体。 */
export function parseExternalWorkStatus(body: unknown): ExternalWorkStatusParse {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: '请求体必须是 JSON 对象，例如 {"state":"working","text":"跑测试"}' };
  }
  const o = body as Record<string, unknown>;
  if (!('state' in o)) {
    return { ok: false, message: `state 必填：${EXTERNAL_STATES.join(' / ')} / null（清空）` };
  }
  const rawState = o.state;
  if (rawState !== null && !EXTERNAL_STATES.includes(rawState as HostWorkStatusState)) {
    return {
      ok: false,
      message: `state 只能是 ${EXTERNAL_STATES.join(' / ')} 或 null，收到 ${JSON.stringify(rawState)}`,
    };
  }
  const state = rawState as HostWorkStatusState | null;

  let sessionId: string | null = null;
  if (o.sessionId !== undefined && o.sessionId !== null) {
    if (typeof o.sessionId !== 'string') return { ok: false, message: 'sessionId 必须是字符串或 null' };
    const id = o.sessionId.trim();
    if (Array.from(id).length > SESSION_ID_MAX) {
      return { ok: false, message: `sessionId 长度不能超过 ${SESSION_ID_MAX}` };
    }
    sessionId = id === '' ? null : id;
  }

  let sessionName: string | null = null;
  if (o.sessionName !== undefined && o.sessionName !== null) {
    if (typeof o.sessionName !== 'string') return { ok: false, message: 'sessionName 必须是字符串或 null' };
    sessionName = truncateText(o.sessionName, SESSION_NAME_MAX);
  }

  let text: string | null = null;
  if (o.text !== undefined && o.text !== null) {
    if (typeof o.text !== 'string') return { ok: false, message: 'text 必须是字符串' };
    text = truncateText(o.text, TASK_TEXT_MAX);
  }

  let ttlSec = EXTERNAL_STATUS_DEFAULT_TTL_SEC;
  if (o.ttlSec !== undefined && o.ttlSec !== null) {
    const n = Number(o.ttlSec);
    if (!Number.isFinite(n) || n < 0) return { ok: false, message: 'ttlSec 必须是 >= 0 的数字（0 = 不自动清）' };
    if (n > EXTERNAL_STATUS_MAX_TTL_SEC) {
      return { ok: false, message: `ttlSec 上限 ${EXTERNAL_STATUS_MAX_TTL_SEC} 秒（一天）` };
    }
    ttlSec = Math.floor(n);
  }

  return { ok: true, value: { sessionId, sessionName, state, text, ttlSec } };
}
