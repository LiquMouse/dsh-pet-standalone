/**
 * dsh-pet-ng-bridge —— dsh-tui 宿主侧 Cordis 插件入口。
 *
 * 只做一件事：监听 DSH 的 `session/event`，把每个会话的工作状态通过本机 HTTP
 * 推给 dsh-pet-ng。插件本身不监听端口、不依赖浏览器、不注入 webServer/connection/llm
 * 等与桥接无关的宿主服务。
 *
 * 发送策略：
 *   - 关键事件立即发（审批、工具报错、压缩、子代理、回合结束）；
 *   - 普通事件按 sessionId 合并 75ms，避免每个原始事件都打一次 HTTP；
 *   - 活跃会话每 25 秒心跳一次，刷新对应的 ttlSec；
 *   - 服务不可用时只退避重试，绝不在事件回调里同步等待网络。
 */

import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { Buffer } from 'node:buffer';
import { isIP } from 'node:net';
import process from 'node:process';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { URL } from 'node:url';

export const name = 'dsh-pet-ng-bridge';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:7340';
export const DEFAULT_PORT = 7340;
export const PORT_SCAN_LIMIT = 25;
export const API_PREFIX = '/dsh-pet-ng-7340';
export const WORK_STATUS_PATH = `${API_PREFIX}/work-status`;

export const DEFAULT_TTL_SEC = 75;
export const DEFAULT_HEARTBEAT_MS = 25_000;
export const DEFAULT_FLUSH_DELAY_MS = 75;
export const DEFAULT_TERMINAL_MS = 4_000;
export const DEFAULT_AGENT_IDLE_GRACE_MS = 1_500;
export const DEFAULT_IDLE_ACTIVE_MS = 5 * 60_000;
export const DEFAULT_IDLE_WAITING_MS = 30 * 60_000;
export const DEFAULT_RETRY_BASE_MS = 1_000;
export const DEFAULT_RETRY_MAX_MS = 30_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 3_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 350;

const TERMINAL_STATES = new Set(['success', 'error']);
const NON_TERMINAL_STATES = new Set(['thinking', 'working', 'result', 'waiting', 'compacting', 'subagent']);
const USER_QUESTION_TOOL = 'ask_user_question';

const NOOP_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
});

function loggerOf(value) {
  if (!value || typeof value !== 'object') return NOOP_LOGGER;
  return {
    debug: typeof value.debug === 'function' ? value.debug.bind(value) : NOOP_LOGGER.debug,
    info: typeof value.info === 'function' ? value.info.bind(value) : NOOP_LOGGER.info,
    warn: typeof value.warn === 'function' ? value.warn.bind(value) : NOOP_LOGGER.warn,
    error: typeof value.error === 'function' ? value.error.bind(value) : NOOP_LOGGER.error,
  };
}

/** 取第一个非空字符串。 */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/** session/title 的 data.title 可能是字符串，也可能是带 text/title/name 的对象。 */
export function titleOf(value) {
  const direct = firstString(value);
  if (direct) return direct;
  if (!value || typeof value !== 'object') return null;
  return firstString(value.text, value.title, value.name);
}

/** 从 session header / 顶层读取显示名。 */
export function sessionTitleOf(session) {
  if (!session || typeof session !== 'object') return null;
  const header = session.header && typeof session.header === 'object' ? session.header : null;
  return titleOf(header?.title) ?? titleOf(header?.name) ?? titleOf(session.title) ?? titleOf(session.name);
}

/**
 * 会话名兜底：dsh-tui 有些会话 id 形如 `session-<uuid>`，直接 slice(0, 8) 只会得到毫无意义的
 * `session-`。先剥掉这段前缀再取前 8 位；剥完为空（纯前缀 / 空 id）则取末 8 位。
 */
export function fallbackSessionName(sessionId) {
  const id = String(sessionId ?? '').trim();
  if (id === '') return 'unknown';
  const stripped = id.replace(/^session-/, '');
  return (stripped || id).slice(0, 8);
}

/** header.id 优先，回落顶层 id；拿不到返回 'unknown'（与宿主其他监听器同口径）。 */
export function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return 'unknown';
  return String(session.header?.id ?? session.id ?? 'unknown');
}

/** 子会话的父会话 id（header.parentSession 是持久化事实）。 */
export function parentSessionIdOf(session) {
  if (!session || typeof session !== 'object') return null;
  const raw = session.header?.parentSession ?? session.parentSession;
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

/** origin=subagent / delegationDepth>0 才算子会话；普通 fork 也有 parentSession，不能据此过滤。 */
export function isSubagentSession(session) {
  if (!session || typeof session !== 'object') return false;
  const header = session.header;
  if (header?.origin === 'subagent') return true;
  return typeof header?.delegationDepth === 'number' && header.delegationDepth > 0;
}

/** 从 `agent/status` / `agent/disposed` 载荷里取会话 id。 */
export function agentSessionIdOf(payload) {
  const agent = payload?.agent;
  const session = agent?.session;
  return String(session?.header?.id ?? session?.id ?? agent?.sessionId ?? payload?.sessionId ?? 'unknown');
}

/** 事件序号：没有 seq 的宿主事件用 0。 */
export function eventSeqOf(event) {
  const seq = Number(event?.seq);
  return Number.isFinite(seq) && seq >= 0 ? seq : 0;
}

/** tool/result 的两种错误形状：data.error 或 data.message.isError。 */
export function isToolResultError(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object') return false;
  if (data.error !== undefined && data.error !== null) return true;
  return data.message?.isError === true;
}

/** 子代理工具名。DSH 里有 subagent / subagent_fork 两种历史命名。 */
export function isSubagentToolName(name) {
  const value = String(name ?? '').toLowerCase();
  return value === 'subagent' || value === 'subagent_fork' || value.startsWith('subagent/');
}

/** todo/write 的当前任务：最后一个 in_progress，否则第一个 pending。 */
export function taskFromTodo(event, max = 40) {
  const todos = Array.isArray(event?.data?.todos) ? event.data.todos : [];
  let current;
  for (const todo of todos) {
    if (todo?.status === 'in_progress') current = todo;
  }
  if (!current) current = todos.find((todo) => todo?.status === 'pending');
  return truncateText(current?.content, max);
}

/** 按码点截断，不把 emoji 代理对劈成半个。 */
export function truncateText(value, max = 80) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join('')}…` : text;
}

function toolNameOf(event) {
  return firstString(event?.data?.name, event?.data?.toolName);
}

function callIdOf(event) {
  return firstString(event?.data?.callId, event?.data?.toolCallId, event?.data?.message?.toolCallId);
}

function questionTextOf(event) {
  const raw = event?.data?.arguments;
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const parsed = JSON.parse(raw);
    const questions = Array.isArray(parsed?.questions) ? parsed.questions : [];
    return truncateText(questions[0]?.question, 60);
  } catch {
    return null;
  }
}

/** 只允许回环 host：127.0.0.0/8、localhost、::1。 */
export function isLoopbackHost(hostname) {
  const host = String(hostname ?? '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  return isIP(host) === 4 && host.startsWith('127.');
}

function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return { error: 'empty base URL' };
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return { error: `invalid URL: ${raw}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: `unsupported protocol: ${url.protocol}` };
  }
  if (!isLoopbackHost(url.hostname)) {
    return { error: `only loopback hosts are allowed, got ${url.hostname}` };
  }
  if (url.username !== '' || url.password !== '') {
    return { error: 'credentials in DSH_PET_NG_URL are not allowed' };
  }
  return { baseUrl: url.origin };
}

function requestHostname(url) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

function likelyPetHealth(json) {
  const healthName = String(json?.name ?? '').toLowerCase();
  return healthName.includes('dsh-pet') || healthName.includes('dsh pet') || healthName.includes('petng');
}

/**
 * 本机 HTTP transport。
 *
 * 默认地址从 7340 开始逐端口探测 `/health`；扫描范围与 dsh-pet-ng 自身的
 * PORT_SCAN_LIMIT 一致（7340..7364）。DHS_PET_NG_URL 显式配置时只访问该地址，
 * 不扫描其他端口。
 */
export function createHttpTransport(options = {}) {
  const logger = loggerOf(options.logger);
  const envUrl = typeof options.baseUrl === 'string' ? options.baseUrl.trim() : '';
  const explicit = envUrl === '' ? { baseUrl: null } : normalizeBaseUrl(envUrl);
  const autoDiscover = options.autoDiscover !== false;
  const requestTimeoutMs = Number(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const probeTimeoutMs = Number(options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const retryAfterFailureMs = Number(options.retryAfterFailureMs ?? 1_000);
  const warnThrottleMs = 5_000;

  const httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 4 });
  const httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 4 });

  let currentBase = explicit.baseUrl ?? null;
  let discoveryPromise = null;
  let nextProbeAt = 0;
  let lastWarnAt = 0;

  function warnThrottled(message) {
    const now = Date.now();
    if (now - lastWarnAt < warnThrottleMs) return;
    lastWarnAt = now;
    logger.warn(message);
  }

  function rawRequest(url, options = {}) {
    const method = options.method ?? 'GET';
    const body = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body), 'utf8');
    const timeoutMs = Number(options.timeoutMs ?? requestTimeoutMs);
    const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const agent = url.protocol === 'https:' ? httpsAgent : httpAgent;
    const headers = { accept: 'application/json' };
    if (body) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(body.length);
    }

    return new Promise((resolve, reject) => {
      const req = requestFn(
        {
          protocol: url.protocol,
          hostname: requestHostname(url),
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          agent,
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (text.length < 64 * 1024) text += chunk;
          });
          res.on('end', () => {
            let json;
            try {
              json = text === '' ? undefined : JSON.parse(text);
            } catch {
              json = undefined;
            }
            resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, text, json });
          });
          res.on('error', reject);
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timeout after ${timeoutMs}ms`)));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  async function probe(baseUrl) {
    const res = await rawRequest(new URL('/health', `${baseUrl}/`), { timeoutMs: probeTimeoutMs });
    return res.statusCode === 200 && likelyPetHealth(res.json);
  }

  async function discover() {
    if (explicit.error) return null;
    if (currentBase) return currentBase;
    if (!autoDiscover) {
      currentBase = explicit.baseUrl ?? DEFAULT_BASE_URL;
      return currentBase;
    }
    if (Date.now() < nextProbeAt) return null;
    if (discoveryPromise) return discoveryPromise;

    discoveryPromise = (async () => {
      for (let offset = 0; offset < PORT_SCAN_LIMIT; offset += 1) {
        const port = DEFAULT_PORT + offset;
        const candidate = `http://127.0.0.1:${port}`;
        try {
          if (await probe(candidate)) {
            currentBase = candidate;
            logger.info(`[dsh-pet-ng-bridge] connected to ${candidate}`);
            return candidate;
          }
        } catch {
          // 该端口没有 dsh-pet-ng；继续找下一个顺延端口。
        }
      }
      nextProbeAt = Date.now() + retryAfterFailureMs;
      return null;
    })().finally(() => {
      discoveryPromise = null;
    });

    return discoveryPromise;
  }

  async function post(payload) {
    if (explicit.error) {
      return { ok: false, retryable: false, error: explicit.error };
    }
    const base = await discover();
    if (!base) return { ok: false, retryable: true, error: 'dsh-pet-ng not found on 127.0.0.1' };

    try {
      const res = await rawRequest(new URL(WORK_STATUS_PATH, `${base}/`), {
        method: 'POST',
        body: payload,
        timeoutMs: requestTimeoutMs,
      });
      if (res.statusCode >= 200 && res.statusCode < 300) return { ok: true };
      const detail = firstString(res.json?.error, res.text) ?? `HTTP ${res.statusCode}`;
      if (res.statusCode >= 500) {
        warnThrottled(`[dsh-pet-ng-bridge] work-status HTTP ${res.statusCode}: ${detail}`);
        return { ok: false, retryable: true, error: detail };
      }
      logger.warn(`[dsh-pet-ng-bridge] work-status rejected (${res.statusCode}): ${detail}`);
      return { ok: false, retryable: false, error: detail };
    } catch (error) {
      if (!explicit.baseUrl) currentBase = null;
      nextProbeAt = Date.now() + retryAfterFailureMs;
      warnThrottled(`[dsh-pet-ng-bridge] work-status unavailable: ${error instanceof Error ? error.message : error}`);
      return { ok: false, retryable: true, error: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    post,
    close() {
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}

function clonePayload(payload) {
  return {
    sessionId: payload.sessionId,
    sessionName: payload.sessionName,
    state: payload.state,
    text: payload.text,
    ttlSec: payload.ttlSec,
  };
}

/**
 * 创建桥接状态机。导出供单测直接驱动，不需要启动真实 dsh-tui。
 *
 * @param {object} [options]
 * @param {object} [options.transport] `{ post(payload), close?() }`，默认真实 HTTP
 * @param {(payload: object) => Promise<boolean>} [options.post] 仅测试用的 transport 简写
 * @param {string} [options.baseUrl] DSH_PET_NG_URL 的显式值
 * @param {NodeJS.ProcessEnv} [options.env] 默认 process.env
 */
export function createBridge(options = {}) {
  const env = options.env ?? process.env;
  const logger = loggerOf(options.logger);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const configuredBaseUrl = firstString(options.baseUrl, env.DSH_PET_NG_URL);
  const transport =
    options.transport ??
    (typeof options.post === 'function'
      ? { post: options.post }
      : createHttpTransport({
          baseUrl: configuredBaseUrl ?? undefined,
          autoDiscover: options.autoDiscover ?? !configuredBaseUrl,
          logger,
          requestTimeoutMs: options.requestTimeoutMs,
          probeTimeoutMs: options.probeTimeoutMs,
          retryAfterFailureMs: options.retryAfterFailureMs,
        }));

  const ttlSec = Math.max(1, Math.floor(Number(options.ttlSec ?? DEFAULT_TTL_SEC)));
  const flushDelayMs = Math.max(0, Number(options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS));
  const heartbeatMs = Math.max(0, Number(options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS));
  const terminalMs = Math.max(0, Number(options.terminalMs ?? DEFAULT_TERMINAL_MS));
  const agentIdleGraceMs = Math.max(0, Number(options.agentIdleGraceMs ?? DEFAULT_AGENT_IDLE_GRACE_MS));
  const idleActiveMs = Math.max(1_000, Number(options.idleActiveMs ?? DEFAULT_IDLE_ACTIVE_MS));
  const idleWaitingMs = Math.max(idleActiveMs, Number(options.idleWaitingMs ?? DEFAULT_IDLE_WAITING_MS));
  const retryBaseMs = Math.max(100, Number(options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS));
  const retryMaxMs = Math.max(retryBaseMs, Number(options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS));

  const sessions = new Map();
  const titles = new Map();
  const childParents = new Map();
  const terminalTimers = new Map();
  const idleTimers = new Map();
  /** 标题缓存的上限：按插入顺序淘汰，防长跑进程无限增长（会话名只有几十字符，512 条足够） */
  const MAX_REMEMBERED_TITLES = 512;
  const queue = new Map();
  const urgent = new Set();

  let disposed = false;
  let flushTimer = null;
  let flushPromise = null;
  let retryTimer = null;
  let retryDelayMs = retryBaseMs;
  let heartbeatTimer = null;
  let fallbackCallId = 0;

  function scheduleFlush(delayMs) {
    if (disposed) return;
    if (flushTimer !== null) {
      if (delayMs > 0) return;
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushQueue();
    }, delayMs);
    flushTimer.unref?.();
  }

  function scheduleRetry() {
    if (disposed || retryTimer !== null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      scheduleFlush(0);
    }, retryDelayMs);
    retryTimer.unref?.();
    retryDelayMs = Math.min(retryDelayMs * 2, retryMaxMs);
  }

  function normalizePostResult(result) {
    if (result === true || result === undefined) return { ok: true, retryable: false };
    if (result === false || result === null) {
      return { ok: false, retryable: true };
    }
    return { ok: result.ok === true, retryable: result.retryable !== false };
  }

  async function flushQueue() {
    if (disposed) return;
    if (flushPromise) return flushPromise;
    flushPromise = (async () => {
      while (!disposed && queue.size > 0) {
        let key;
        for (const candidate of queue.keys()) {
          if (urgent.has(candidate)) {
            key = candidate;
            break;
          }
        }
        if (key === undefined) key = queue.keys().next().value;
        if (key === undefined) break;

        const payload = queue.get(key);
        queue.delete(key);
        urgent.delete(key);
        if (!payload) continue;

        let result;
        try {
          result = normalizePostResult(await transport.post(clonePayload(payload)));
        } catch (error) {
          logger.warn(`[dsh-pet-ng-bridge] transport error: ${error instanceof Error ? error.message : error}`);
          result = { ok: false, retryable: true };
        }

        if (result.ok) {
          retryDelayMs = retryBaseMs;
          continue;
        }
        if (!result.retryable) {
          logger.warn(`[dsh-pet-ng-bridge] dropping payload rejected by dsh-pet-ng`);
          continue;
        }
        if (!queue.has(key)) queue.set(key, payload);
        scheduleRetry();
        break;
      }
    })().finally(() => {
      flushPromise = null;
      if (!disposed && queue.size > 0 && flushTimer === null && retryTimer === null) {
        scheduleFlush(flushDelayMs);
      }
    });
    return flushPromise;
  }

  async function flushNow() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    await flushQueue();
  }

  function payloadOf(entry, state = entry.state, text = entry.text) {
    return {
      sessionId: entry.sessionId,
      sessionName: entry.sessionName,
      state,
      text,
      ttlSec: state === null ? 0 : ttlSec,
    };
  }

  function enqueue(entry, immediate = false) {
    if (disposed || !entry) return;
    queue.set(entry.sessionId, payloadOf(entry));
    if (immediate) {
      urgent.add(entry.sessionId);
      scheduleFlush(0);
    } else {
      urgent.delete(entry.sessionId);
      scheduleFlush(flushDelayMs);
    }
  }

  function clearTerminalTimer(entry) {
    const timer = terminalTimers.get(entry.sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      terminalTimers.delete(entry.sessionId);
    }
    entry.terminalUntil = 0;
    entry.terminalToken += 1;
    return entry.terminalToken;
  }

  function setText(entry, text, source) {
    entry.text = text ?? null;
    entry.textSource = text ? source : null;
  }

  function setState(entry, state, options = {}) {
    const immediate = options.immediate === true;
    const text = options.text !== undefined ? options.text : entry.text;
    const textSource = options.text !== undefined ? options.textSource : entry.textSource;
    const changed = entry.state !== state || entry.text !== (text ?? null);
    entry.state = state;
    setText(entry, text, textSource);
    entry.updatedAt = now();
    if (changed || options.force === true) enqueue(entry, immediate);
    return changed;
  }

  function setNonTerminalState(entry, state, options = {}) {
    clearTerminalTimer(entry);
    return setState(entry, state, options);
  }

  function cancelIdleClear(entry) {
    const timer = idleTimers.get(entry.sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      idleTimers.delete(entry.sessionId);
    }
    entry.idleToken += 1;
  }

  /**
   * DSH 的 `agent/status=idle` 是比“等某个 turn/end 事件”更可靠的兜底：
   * 如果 turn/end 丢了（插件重载、事件顺序、异常），旧的 working/result 条目会继续被心跳
   * 刷新 TTL，宠物于是一直显示“正在处理”。这里在 agent 空闲后给一小段收尾动画窗口，
   * 然后清掉 session；新的 session/event 会取消这个定时器。
   */
  function scheduleIdleClear(entry) {
    cancelIdleClear(entry);
    if (disposed || !sessions.has(entry.sessionId)) return;
    if (entry.state === null || TERMINAL_STATES.has(entry.state)) return;
    if (entry.state === 'waiting' || entry.state === 'compacting' || entry.activeSubagents.size > 0) return;
    const token = entry.idleToken;
    const timer = setTimeout(() => {
      idleTimers.delete(entry.sessionId);
      if (disposed || sessions.get(entry.sessionId) !== entry) return;
      if (entry.idleToken !== token || entry.agentRunning) return;
      if (entry.state === 'waiting' || entry.state === 'compacting' || entry.activeSubagents.size > 0) return;
      if (entry.terminalUntil !== 0) return;
      clearSession(entry.sessionId, true);
    }, agentIdleGraceMs);
    timer.unref?.();
    idleTimers.set(entry.sessionId, timer);
  }

  /**
   * 记住会话标题。**生命周期与会话条目解耦**：DSH 对每个会话只发一次 `session/title`，
   * 而条目会在每轮结束时被清掉（终态过期 / aborted / 空闲 / TTL）。标题若跟着条目一起删，
   * 下一轮就只能退回 id 兜底——现象正是「第二轮起显示 `session-：…`」。
   */
  function rememberTitle(sessionId, title) {
    if (!title) return;
    titles.delete(sessionId); // 重新插入到末尾：近似 LRU
    titles.set(sessionId, title);
    while (titles.size > MAX_REMEMBERED_TITLES) {
      const oldest = titles.keys().next().value;
      if (oldest === undefined) break;
      titles.delete(oldest);
    }
  }

  /** 会话真的没了（disposed）才丢标题；条目清空不属于这里。 */
  function forgetTitle(sessionId) {
    titles.delete(sessionId);
  }

  function entryFor(sessionId, session) {
    let entry = sessions.get(sessionId);
    const title = titles.get(sessionId) ?? sessionTitleOf(session);
    if (title) rememberTitle(sessionId, title);
    if (!entry) {
      entry = {
        sessionId,
        sessionName: title ?? fallbackSessionName(sessionId),
        state: null,
        text: null,
        textSource: null,
        seq: 0,
        updatedAt: now(),
        lastEventAt: now(),
        terminalUntil: 0,
        terminalToken: 0,
        activeSubagents: new Map(),
        compacting: false,
        priorState: null,
        approval: null,
        lastToolName: null,
        agentRunning: true,
        idleToken: 0,
      };
      sessions.set(sessionId, entry);
    } else if (title && entry.sessionName !== title) {
      entry.sessionName = title;
      enqueue(entry, false);
    }
    return entry;
  }

  function childLabel(childId) {
    return titles.get(childId) ?? fallbackSessionName(childId);
  }

  function subagentText(entry) {
    const first = entry.activeSubagents.values().next().value;
    const suffix = entry.activeSubagents.size > 1 ? `等 ${entry.activeSubagents.size} 个` : '';
    return first ? `子代理运行中：${first.label}${suffix}` : '子代理运行中';
  }

  function capturePriorState(entry) {
    if (
      entry.state &&
      !TERMINAL_STATES.has(entry.state) &&
      entry.state !== 'waiting' &&
      entry.state !== 'compacting' &&
      entry.state !== 'subagent'
    ) {
      entry.priorState = entry.state;
    }
  }

  function restoreAfterTransient(entry, preferred) {
    if (entry.activeSubagents.size > 0) return 'subagent';
    if (preferred && NON_TERMINAL_STATES.has(preferred)) return preferred;
    if (entry.priorState && NON_TERMINAL_STATES.has(entry.priorState)) return entry.priorState;
    return null;
  }

  function showTerminal(entry, state, restoreState, text, immediate = true) {
    const token = clearTerminalTimer(entry);
    entry.state = state;
    setText(entry, text, 'event');
    entry.updatedAt = now();
    entry.terminalUntil = now() + terminalMs;
    enqueue(entry, immediate);

    if (terminalMs <= 0) return;
    const timer = setTimeout(() => {
      terminalTimers.delete(entry.sessionId);
      if (disposed || sessions.get(entry.sessionId) !== entry) return;
      if (entry.terminalToken !== token || entry.state !== state) return;
      entry.terminalUntil = 0;
      const next = restoreAfterTransient(entry, restoreState);
      if (next === 'subagent') {
        setNonTerminalState(entry, 'subagent', {
          text: subagentText(entry),
          textSource: 'event',
          immediate: true,
        });
      } else if (next) {
        setNonTerminalState(entry, next, { text: null, textSource: null, immediate: true });
      } else {
        clearSession(entry.sessionId, true);
      }
    }, terminalMs);
    timer.unref?.();
    terminalTimers.set(entry.sessionId, timer);
  }

  function clearSession(sessionId, immediate = true) {
    const entry = sessions.get(sessionId);
    if (!entry) return false;
    cancelIdleClear(entry);
    clearTerminalTimer(entry);
    sessions.delete(sessionId);
    // 标题**不删**：它属于会话，不属于这一轮的条目（见 rememberTitle 的说明）。
    for (const [childId, parentId] of [...childParents]) {
      if (parentId === sessionId) childParents.delete(childId);
    }
    queue.delete(sessionId);
    urgent.delete(sessionId);
    const payload = payloadOf(entry, null, null);
    queue.set(sessionId, payload);
    if (immediate) urgent.add(sessionId);
    scheduleFlush(immediate ? 0 : flushDelayMs);
    return true;
  }

  function registerSubagent(entry, childId, options = {}) {
    const label = truncateText(options.label, 40) ?? childLabel(childId);
    const existed = entry.activeSubagents.has(childId);
    entry.activeSubagents.set(childId, {
      label,
      mode: options.mode ?? 'unknown',
      source: options.source ?? 'unknown',
      startedAt: entry.activeSubagents.get(childId)?.startedAt ?? now(),
      callId: options.callId ?? null,
    });
    if (!existed) capturePriorState(entry);
    if (entry.state !== 'waiting' && entry.state !== 'compacting' && !TERMINAL_STATES.has(entry.state)) {
      setState(entry, 'subagent', {
        text: subagentText(entry),
        textSource: 'event',
        immediate: options.immediate === true,
      });
    }
  }

  function removeSubagent(entry, childId, immediate = false) {
    const existed = entry.activeSubagents.delete(childId);
    childParents.delete(childId);
    if (!existed) return false;
    if (entry.activeSubagents.size > 0) {
      if (entry.state === 'subagent') {
        setState(entry, 'subagent', { text: subagentText(entry), textSource: 'event', immediate });
      }
      return true;
    }
    if (entry.state !== 'subagent') return true;
    const next = entry.priorState && NON_TERMINAL_STATES.has(entry.priorState) ? entry.priorState : null;
    entry.priorState = null;
    if (next) {
      setNonTerminalState(entry, next, { text: null, textSource: null, immediate });
    } else {
      clearSession(entry.sessionId, immediate);
    }
    return true;
  }

  function updateChildTitle(childId, parentId, title) {
    if (!parentId) return;
    const parent = sessions.get(parentId);
    if (!parent) return;
    const child = parent.activeSubagents.get(childId);
    if (!child) return;
    child.label = truncateText(title, 40) ?? child.label;
    if (parent.state === 'subagent') {
      setState(parent, 'subagent', { text: subagentText(parent), textSource: 'event', immediate: false });
    }
  }

  function handleChildEvent(session, event) {
    const childId = sessionIdOf(session);
    const parentId = parentSessionIdOf(session) ?? childParents.get(childId) ?? null;
    if (!parentId) return;
    childParents.set(childId, parentId);
    const parent = sessions.get(parentId);
    if (!parent) return;

    parent.lastEventAt = now();
    const type = String(event?.type ?? '');
    if (type === 'session/disposed') {
      removeSubagent(parent, childId, true);
      forgetTitle(childId);
      return;
    }
    if (type === 'turn/end') {
      removeSubagent(parent, childId, true);
      return;
    }
    if (type === 'turn/start' || type === 'tool/call' || type === 'assistant/message') {
      registerSubagent(parent, childId, {
        label: titles.get(childId) ?? sessionTitleOf(session),
        source: 'child-session',
        immediate: false,
      });
    }
  }

  function handleTitleEvent(session, event) {
    const sessionId = sessionIdOf(session);
    const title = titleOf(event?.data?.title);
    if (sessionId === 'unknown' || !title) return;
    rememberTitle(sessionId, title);
    if (isSubagentSession(session)) {
      updateChildTitle(sessionId, parentSessionIdOf(session) ?? childParents.get(sessionId) ?? null, title);
      return;
    }
    const entry = sessions.get(sessionId);
    if (entry && entry.sessionName !== title) {
      entry.sessionName = title;
      enqueue(entry, false);
    }
  }

  function handleInboxSpliced(entry, event) {
    const inserted = Array.isArray(event?.data?.inserted) ? event.data.inserted : [];
    let changed = false;
    for (const item of inserted) {
      const source = item?.source;
      if (!source || typeof source !== 'object') continue;
      if (source.kind !== 'subagent-settled') continue;
      const childId = firstString(source.senderSessionId, item?.id);
      if (!childId) continue;
      changed = removeSubagent(entry, childId, false) === true || changed;
    }
    if (changed) entry.lastEventAt = now();
  }

  function handleParentEvent(session, event) {
    const entry = entryFor(sessionIdOf(session), session);
    const type = String(event?.type ?? '');
    entry.seq = eventSeqOf(event);
    entry.lastEventAt = now();

    const activeEvent =
      type === 'turn/start' ||
      type === 'step/start' ||
      type === 'tool/call' ||
      type === 'tool/result' ||
      type === 'approval/asked' ||
      type === 'approval/decided' ||
      type === 'compaction/start' ||
      type === 'compaction/summary' ||
      type === 'compaction/end' ||
      type === 'subagent/catalog' ||
      type === 'agent/inbox/spliced' ||
      type === 'todo/write';
    if (activeEvent) {
      entry.agentRunning = true;
      cancelIdleClear(entry);
    }
    if (type === 'turn/end' || type === 'session/disposed') entry.agentRunning = false;

    switch (type) {
      case 'turn/start': {
        clearTerminalTimer(entry);
        entry.priorState = null;
        entry.compacting = false;
        entry.approval = null;
        setState(entry, entry.activeSubagents.size > 0 ? 'subagent' : 'thinking', {
          text: entry.activeSubagents.size > 0 ? subagentText(entry) : null,
          textSource: entry.activeSubagents.size > 0 ? 'event' : null,
          immediate: false,
        });
        break;
      }
      case 'step/start': {
        // 一个 turn 内会有多个 step：每次 tool/result 后，模型重新思考时 DSH 先发 step/start。
        // 只靠 turn/start 会让后续思考永远停在 result/working，必须在这里恢复 thinking。
        if (entry.state !== 'waiting' && entry.state !== 'compacting' && !TERMINAL_STATES.has(entry.state)) {
          const next = entry.activeSubagents.size > 0 ? 'subagent' : 'thinking';
          setState(entry, next, {
            text: next === 'subagent' ? subagentText(entry) : null,
            textSource: next === 'subagent' ? 'event' : null,
            immediate: false,
          });
        }
        break;
      }
      case 'tool/call': {
        const toolName = toolNameOf(event);
        entry.lastToolName = toolName;
        if (isSubagentToolName(toolName)) {
          const callId = callIdOf(event) ?? `call-${(fallbackCallId += 1)}`;
          registerSubagent(entry, `call:${callId}`, {
            label: toolName ?? 'subagent',
            mode: 'unknown',
            source: 'tool-call',
            callId,
            immediate: true,
          });
        } else if (toolName === USER_QUESTION_TOOL) {
          capturePriorState(entry);
          entry.approval = { id: null, toolName, reason: questionTextOf(event) };
          setState(entry, 'waiting', {
            text: questionTextOf(event) ? `等待回答：${questionTextOf(event)}` : '等待用户回答',
            textSource: 'event',
            immediate: true,
          });
        } else {
          if (entry.activeSubagents.size > 0 && entry.state !== 'waiting' && entry.state !== 'compacting') {
            setState(entry, 'subagent', { text: subagentText(entry), textSource: 'event', immediate: false });
          } else if (entry.state !== 'waiting' && entry.state !== 'compacting') {
            setState(entry, 'working', {
              text: toolName ? `工具：${toolName}` : null,
              textSource: toolName ? 'tool' : null,
              immediate: false,
            });
          }
        }
        break;
      }
      case 'approval/asked': {
        capturePriorState(entry);
        const toolName = firstString(event?.data?.toolName, event?.data?.name);
        const reason = truncateText(event?.data?.reason, 60);
        entry.approval = { id: firstString(event?.data?.id), toolName, reason };
        setState(entry, 'waiting', {
          text: reason ?? (toolName ? `等待审批：${toolName}` : '等待审批'),
          textSource: 'event',
          immediate: true,
        });
        break;
      }
      case 'approval/decided': {
        entry.approval = null;
        const next = entry.activeSubagents.size > 0 ? 'subagent' : (entry.priorState ?? 'thinking');
        entry.priorState = null;
        setNonTerminalState(entry, next, {
          text: next === 'subagent' ? subagentText(entry) : null,
          textSource: next === 'subagent' ? 'event' : null,
          immediate: true,
        });
        break;
      }
      case 'tool/result': {
        const callId = callIdOf(event);
        if (callId) {
          entry.activeSubagents.delete(`call:${callId}`);
          childParents.delete(`call:${callId}`);
        }
        if (isToolResultError(event)) {
          capturePriorState(entry);
          const tool = entry.lastToolName ? `${entry.lastToolName} ` : '';
          showTerminal(entry, 'error', entry.priorState, `${tool}执行失败`, true);
        } else if (entry.activeSubagents.size > 0) {
          setState(entry, 'subagent', { text: subagentText(entry), textSource: 'event', immediate: false });
        } else {
          setNonTerminalState(entry, 'result', {
            text: entry.textSource === 'tool' ? null : entry.text,
            textSource: entry.textSource === 'tool' ? null : entry.textSource,
            immediate: false,
          });
        }
        break;
      }
      case 'compaction/start': {
        capturePriorState(entry);
        entry.compacting = true;
        setState(entry, 'compacting', {
          text: '正在压缩上下文',
          textSource: 'event',
          immediate: true,
        });
        break;
      }
      case 'compaction/summary': {
        if (entry.compacting) {
          setState(entry, 'compacting', {
            text: '正在生成摘要',
            textSource: 'event',
            immediate: false,
          });
        }
        break;
      }
      case 'compaction/end': {
        entry.compacting = false;
        const failed = event?.data?.error !== undefined && event?.data?.error !== null;
        if (failed) {
          showTerminal(entry, 'error', entry.priorState, '压缩上下文失败', true);
          break;
        }
        const next = restoreAfterTransient(entry, entry.priorState);
        entry.priorState = null;
        if (next === 'subagent') {
          setNonTerminalState(entry, 'subagent', {
            text: subagentText(entry),
            textSource: 'event',
            immediate: true,
          });
        } else if (next) {
          setNonTerminalState(entry, next, { text: null, textSource: null, immediate: true });
        } else {
          clearSession(entry.sessionId, true);
        }
        break;
      }
      case 'subagent/catalog': {
        const childId = firstString(event?.data?.childId, event?.data?.id);
        if (!childId) break;
        childParents.set(childId, entry.sessionId);
        registerSubagent(entry, childId, {
          label: firstString(event?.data?.label),
          mode: firstString(event?.data?.mode) ?? 'unknown',
          source: 'catalog',
          immediate: true,
        });
        break;
      }
      case 'agent/inbox/spliced': {
        handleInboxSpliced(entry, event);
        break;
      }
      case 'todo/write': {
        setText(entry, taskFromTodo(event), 'todo');
        enqueue(entry, false);
        break;
      }
      case 'turn/end': {
        const kind = String(event?.data?.reason?.kind ?? '');
        if (kind === 'completed') {
          if (entry.activeSubagents.size > 0) {
            entry.priorState = null;
            setState(entry, 'subagent', { text: subagentText(entry), textSource: 'event', immediate: true });
          } else {
            showTerminal(entry, 'success', null, null, true);
          }
        } else if (kind === 'error' || kind === 'max-tokens' || kind === 'timeout') {
          showTerminal(entry, 'error', null, null, true);
        } else if (kind === 'blocked') {
          setNonTerminalState(entry, 'waiting', {
            text: '等待确认',
            textSource: 'event',
            immediate: true,
          });
        } else {
          clearSession(entry.sessionId, true);
        }
        break;
      }
      case 'session/disposed': {
        clearSession(entry.sessionId, true);
        forgetTitle(entry.sessionId); // 会话真的没了：这时才丢标题
        break;
      }
      default:
        break;
    }
  }

  function handleSessionEvent(session, event) {
    if (disposed || !event || typeof event !== 'object' || typeof event.type !== 'string') return;
    if (event.type === 'session/title') {
      handleTitleEvent(session, event);
      return;
    }
    if (sessionIdOf(session) === 'unknown') return;
    if (isSubagentSession(session)) {
      handleChildEvent(session, event);
      return;
    }
    handleParentEvent(session, event);
  }

  function handleAgentError(payload) {
    if (disposed || sessions.size !== 1) return;
    const entry = sessions.values().next().value;
    if (!entry) return;
    const message = truncateText(payload?.error?.message ?? payload?.error ?? '生成失败', 60);
    showTerminal(entry, 'error', entry.priorState, message, true);
  }

  /** agent 生命周期是 turn/end 之外的兜底：idle → 收尾后清状态；running → 取消空闲清理。 */
  function handleAgentStatus(payload) {
    if (disposed) return;
    const sessionId = agentSessionIdOf(payload);
    const entry = sessions.get(sessionId);
    if (!entry) return;
    const status = String(payload?.status ?? '');
    entry.lastEventAt = now();
    if (status === 'running') {
      entry.agentRunning = true;
      cancelIdleClear(entry);
      return;
    }
    entry.agentRunning = false;
    scheduleIdleClear(entry);
  }

  function handleAgentDisposed(payload) {
    if (disposed) return;
    const sessionId = agentSessionIdOf(payload);
    if (sessionId === 'unknown') return;
    clearSession(sessionId, true);
    forgetTitle(sessionId);
  }

  function idleThreshold(entry) {
    if (entry.state === 'waiting' || entry.approval) return idleWaitingMs;
    return idleActiveMs;
  }

  function heartbeatNow() {
    if (disposed) return;
    const current = now();
    for (const entry of [...sessions.values()]) {
      if (!entry.state) continue;
      if (
        entry.agentRunning === false &&
        entry.terminalUntil === 0 &&
        entry.state !== 'waiting' &&
        entry.state !== 'compacting' &&
        entry.activeSubagents.size === 0
      ) {
        clearSession(entry.sessionId, true);
        continue;
      }
      if (current - entry.lastEventAt > idleThreshold(entry) && entry.terminalUntil === 0) {
        clearSession(entry.sessionId, true);
        continue;
      }
      if (entry.terminalUntil === 0) enqueue(entry, false);
    }
  }

  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(heartbeatNow, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = null;
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    for (const timer of terminalTimers.values()) clearTimeout(timer);
    terminalTimers.clear();
    for (const timer of idleTimers.values()) clearTimeout(timer);
    idleTimers.clear();

    const entries = [...sessions.values()];
    sessions.clear();
    titles.clear();
    childParents.clear();
    queue.clear();
    urgent.clear();

    const clears = entries.map((entry) =>
      transport
        .post(payloadOf(entry, null, null))
        .then((result) => normalizePostResult(result))
        .catch(() => ({ ok: false, retryable: false })),
    );
    await Promise.allSettled(clears);
    try {
      transport.close?.();
    } catch {
      // 卸载阶段尽力而为：transport 已经失效时不再抛出打断宿主清理。
    }
  }

  function snapshot() {
    return [...sessions.values()].map((entry) => ({
      sessionId: entry.sessionId,
      sessionName: entry.sessionName,
      state: entry.state,
      text: entry.text,
      lastEventAt: entry.lastEventAt,
      terminalUntil: entry.terminalUntil,
      agentRunning: entry.agentRunning,
      compacting: entry.compacting,
      priorState: entry.priorState,
      subagents: [...entry.activeSubagents.entries()].map(([childId, info]) => ({ childId, ...info })),
    }));
  }

  return {
    handleSessionEvent,
    handleAgentError,
    handleAgentStatus,
    handleAgentDisposed,
    flushNow,
    heartbeatNow,
    dispose,
    snapshot,
  };
}

/**
 * Cordis 宿主插件入口。
 *
 * @param {{
 *   on?: (name: string, listener: (...args: unknown[]) => void) => (() => void) | void,
 *   effect?: (factory: () => (() => void) | void, label?: string) => unknown,
 *   logger?: object
 * }} ctx
 */
export function apply(ctx) {
  const bridge = createBridge({ logger: ctx?.logger });
  const disposers = [];

  if (typeof ctx?.on === 'function') {
    disposers.push(ctx.on('session/event', (session, event) => bridge.handleSessionEvent(session, event)));
    disposers.push(ctx.on('agent/status', (payload) => bridge.handleAgentStatus(payload)));
    disposers.push(ctx.on('agent/disposed', (payload) => bridge.handleAgentDisposed(payload)));
    disposers.push(ctx.on('agent/error', (payload) => bridge.handleAgentError(payload)));
  }

  const teardown = () => {
    for (const dispose of disposers) {
      try {
        dispose?.();
      } catch {
        // 监听器卸载失败不应阻止 bridge 清理自己的会话与 HTTP 连接。
      }
    }
    void bridge.dispose();
  };

  if (typeof ctx?.effect === 'function') {
    return ctx.effect(() => teardown, 'dsh-pet-ng-bridge: DSH session events → dsh-pet-ng work-status');
  }
  return teardown;
}
