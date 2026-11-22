/**
 * 工作状态的发布与「外部状态灯」。
 *
 * 两件事：
 *   1. **快照发布**：把 WorkStatusStore 的聚合结果写进状态仓的 `workStatus` 区。
 *      只在内容真的变了时才写——每次写都会推进 counter，前端据此重播档位动画；会话事件很密
 *      （每个 tool/call 都来），无条件写会把动画刷成幻灯片。判据用**内容**
 *      （state/task/sessionId/sessionName/kind）而不是 store 的 ts。
 *   2. **外部状态灯**（`POST /work-status`）：脚本 / IDE 插件 / CI / dsh-pet-ng-bridge 把桌宠
 *      当状态灯用。每个 sessionId 独立 TTL；旧客户端不传 sessionId 时仍落到固定兼容会话。
 */
import {
  EXTERNAL_STATUS_SESSION,
  WorkStatusStore,
  type ExternalWorkStatusInput,
  type WorkStatusSnapshot,
} from './work-status';

export interface WorkStatusPublisherOptions {
  /** 把快照写进状态仓（`state.writeSection('workStatus', data)`） */
  writeSection: (data: WorkStatusSnapshot) => void;
}

export interface WorkStatusPublisher {
  /** 底层的聚合仓（会话事件、通知管道都要用） */
  store: WorkStatusStore;
  /** 把当前快照写进状态仓（内容没变则跳过） */
  publish(): void;
  /** 外部状态灯：写入 / 清除 */
  applyExternal(input: ExternalWorkStatusInput): void;
  /** 清掉 TTL 定时器（退出时调用） */
  dispose(): void;
}

export function createWorkStatusPublisher(options: WorkStatusPublisherOptions): WorkStatusPublisher {
  const { writeSection } = options;
  const store = new WorkStatusStore();

  let publishedWork = '\u0000';
  const publish = (): void => {
    const snap = store.snapshot();
    const key = [
      String(snap.state),
      String(snap.task),
      String(snap.sessionId ?? ''),
      String(snap.sessionName ?? ''),
      String(snap.kind ?? ''),
    ].join('\u0000');
    if (key === publishedWork) return;
    publishedWork = key;
    writeSection(snap);
  };

  /** 每个外部 session 独立计时；value 为 undefined 表示已登记但 ttlSec=0（不自动清）。 */
  const externalClearTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const externalSessionIds = new Set<string>();

  const cancelExternalTimer = (sessionId: string): void => {
    const timer = externalClearTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    externalClearTimers.delete(sessionId);
  };

  const clearExternalSession = (sessionId: string): void => {
    cancelExternalTimer(sessionId);
    externalSessionIds.delete(sessionId);
    if (store.clear(sessionId)) publish();
  };

  const applyExternal = (input: ExternalWorkStatusInput): void => {
    const sessionId = input.sessionId ?? EXTERNAL_STATUS_SESSION;
    // 调用方没带名字就交给 store 保留原值（null），**不要**用 id 兜底编造 `session-` / `dsh-pet-`：
    // 那种占位名每次写入都会覆盖掉 bridge 报来的真标题。
    const sessionName = input.sessionName;

    // 每次写入都重排该 session 的 TTL：后一次写入代表"任务还在继续"，不该被上一条定时器提前清掉。
    cancelExternalTimer(sessionId);

    if (input.state === null) {
      clearExternalSession(sessionId);
      return;
    }

    externalSessionIds.add(sessionId);

    // 终态排他：先扫掉别处遗留的终态（对话刚结束的成功/出错会挂 60s），否则它们按优先级/seq
    // 抢走展示——「灯点亮了，宠物还在演上一轮结果」。进行中的档位不动：那是真的在干活。
    if (input.state === 'success' || input.state === 'error') {
      store.setTerminal(sessionId, input.state, Date.now(), sessionName, 'external');
    } else {
      store.clearTerminal(sessionId);
      store.setState(sessionId, input.state, Date.now(), sessionName, 'external');
    }
    store.setTask(sessionId, input.text);
    publish();

    if (input.ttlSec > 0) {
      const timer = setTimeout(() => {
        externalClearTimers.delete(sessionId);
        clearExternalSession(sessionId);
      }, input.ttlSec * 1000);
      timer.unref?.();
      externalClearTimers.set(sessionId, timer);
    }
  };

  return {
    store,
    publish,
    applyExternal,
    dispose(): void {
      for (const timer of externalClearTimers.values()) clearTimeout(timer);
      externalClearTimers.clear();
      externalSessionIds.clear();
    },
  };
}
