/**
 * 多会话工作状态回归（P1/P2）：
 *   - 新档位 compacting / subagent 追加到枚举末尾；
 *   - 完整优先级 waiting > error > compacting > subagent > working > thinking > result > success；
 *   - 同一会话的 sessionName/task/state 同源，多会话互不串台；
 *   - 外部 /work-status 的旧客户端兼容与每会话独立 TTL。
 *
 * 跑法：node --experimental-strip-types --test src/core/work-status-multisession.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  EXTERNAL_STATUS_SESSION,
  parseExternalWorkStatus,
  pickDisplayed,
  WorkStatusStore,
  type HostWorkStatusState,
} from './work-status.ts';
import { createWorkStatusPublisher } from './work-status-publisher.ts';

const PRIORITY_ORDER: HostWorkStatusState[] = [
  'waiting',
  'error',
  'compacting',
  'subagent',
  'working',
  'thinking',
  'result',
  'success',
];

function seed(store: WorkStatusStore, id: string, state: HostWorkStatusState, name: string, task: string, seq: number) {
  store.setState(id, state, seq, name, state === 'waiting' ? 'approval' : state);
  store.setTask(id, task);
}

describe('WorkStatusStore —— 多会话优先级', () => {
  test('完整优先级：waiting > error > compacting > subagent > working > thinking > result > success', () => {
    for (let i = 0; i < PRIORITY_ORDER.length - 1; i += 1) {
      const s = new WorkStatusStore();
      s.setState('low', PRIORITY_ORDER[i + 1], 999); // 序号更大：只能由优先级决定胜负
      s.setState('high', PRIORITY_ORDER[i], 1);
      assert.equal(s.snapshot().state, PRIORITY_ORDER[i], `${PRIORITY_ORDER[i]} 应压过 ${PRIORITY_ORDER[i + 1]}`);
    }
  });

  test('A=waiting，B=working → waiting；清 A 后回落到 B 且文案跟着 B', () => {
    const s = new WorkStatusStore();
    seed(s, 'a', 'waiting', '前端会话', 'A 的任务', 1);
    seed(s, 'b', 'working', '后端会话', 'B 的任务', 2);

    assert.deepEqual(
      {
        state: s.snapshot().state,
        sessionId: s.snapshot().sessionId,
        sessionName: s.snapshot().sessionName,
        task: s.snapshot().task,
      },
      { state: 'waiting', sessionId: 'a', sessionName: '前端会话', task: 'A 的任务' },
    );

    assert.equal(s.clear('a'), true);
    assert.deepEqual(
      {
        state: s.snapshot().state,
        sessionId: s.snapshot().sessionId,
        sessionName: s.snapshot().sessionName,
        task: s.snapshot().task,
      },
      { state: 'working', sessionId: 'b', sessionName: '后端会话', task: 'B 的任务' },
    );
  });

  test('A=success，B=working → working（终态不压进行中）', () => {
    const s = new WorkStatusStore();
    seed(s, 'a', 'success', 'A', '完成的任务', 10);
    seed(s, 'b', 'working', 'B', '进行中的任务', 1);
    assert.equal(s.snapshot().state, 'working');
    assert.equal(s.snapshot().sessionName, 'B');
  });

  test('A=compacting，B=working → compacting；A=subagent，B=thinking → subagent', () => {
    const compacting = new WorkStatusStore();
    seed(compacting, 'a', 'compacting', '压缩会话', '压缩中', 1);
    seed(compacting, 'b', 'working', '工作会话', '工作', 2);
    assert.equal(compacting.snapshot().state, 'compacting');

    const subagent = new WorkStatusStore();
    seed(subagent, 'a', 'subagent', '子代理会话', '子代理', 1);
    seed(subagent, 'b', 'thinking', '思考会话', '思考', 2);
    assert.equal(subagent.snapshot().state, 'subagent');
  });

  test('同优先级按 updatedAt 取最近，updatedAt 相同再用 seq 决胜', () => {
    const picked = pickDisplayed([
      { sessionId: 'a', state: 'working', seq: 999, task: null, updatedAt: 1 },
      { sessionId: 'b', state: 'working', seq: 1, task: null, updatedAt: 2 },
    ]);
    assert.equal(picked?.sessionId, 'b');

    const tie = pickDisplayed([
      { sessionId: 'a', state: 'working', seq: 1, task: null, updatedAt: 2 },
      { sessionId: 'b', state: 'working', seq: 2, task: null, updatedAt: 2 },
    ]);
    assert.equal(tie?.sessionId, 'b');
  });

  test('状态与会话名/文案始终来自同一个 best session', () => {
    const s = new WorkStatusStore();
    seed(s, 'a', 'waiting', 'A', 'A 的文案', 1);
    seed(s, 'b', 'working', 'B', 'B 的文案', 2);
    s.setSessionName('a', 'A 新标题');

    assert.equal(s.snapshot().sessionId, 'a');
    assert.equal(s.snapshot().sessionName, 'A 新标题');
    assert.equal(s.snapshot().task, 'A 的文案');
    assert.equal(s.snapshot().state, 'waiting');
  });
});

describe('parseExternalWorkStatus —— sessionId/sessionName 与 8 档', () => {
  test('新协议 8 档与 session 字段都接受', () => {
    for (const state of [
      'thinking',
      'working',
      'result',
      'waiting',
      'success',
      'error',
      'compacting',
      'subagent',
      null,
    ]) {
      const r = parseExternalWorkStatus({ sessionId: 's-1', sessionName: '前端会话', state });
      assert.equal(r.ok, true, `${state} 应被接受`);
      if (r.ok) {
        assert.equal(r.value.sessionId, 's-1');
        assert.equal(r.value.sessionName, '前端会话');
      }
    }
  });

  test('旧客户端不传 sessionId/sessionName → null，保持旧全局状态灯路径', () => {
    const r = parseExternalWorkStatus({ state: 'working', text: '跑测试' });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.value.sessionId, null);
      assert.equal(r.value.sessionName, null);
      assert.equal(r.value.text, '跑测试');
    }
  });

  test('sessionId / sessionName / text 类型和长度校验', () => {
    assert.equal(parseExternalWorkStatus({ sessionId: 42, state: 'working' }).ok, false);
    assert.equal(parseExternalWorkStatus({ sessionName: 42, state: 'working' }).ok, false);
    assert.equal(parseExternalWorkStatus({ sessionId: 'x'.repeat(257), state: 'working' }).ok, false);
    const longName = parseExternalWorkStatus({ sessionName: '名'.repeat(100), state: 'working' });
    assert.ok(longName.ok && Array.from(longName.value.sessionName ?? '').length === 81);
  });
});

describe('外部状态灯 —— 每会话 TTL 与旧客户端兼容', () => {
  test('旧客户端不传 sessionId → 落到兼容会话；state:null 只清它', () => {
    const writes: unknown[] = [];
    const publisher = createWorkStatusPublisher({ writeSection: (data) => writes.push(data) });
    publisher.applyExternal({
      sessionId: null,
      sessionName: null,
      state: 'working',
      text: '旧脚本',
      ttlSec: 0,
    });
    assert.equal(publisher.store.has(EXTERNAL_STATUS_SESSION), true);
    // 旧客户端没有会话名 → 不编造占位名（`dsh-pet-`）；气泡只显示 text。
    assert.equal(publisher.store.snapshot().sessionName, null);

    publisher.applyExternal({ sessionId: null, sessionName: null, state: null, text: null, ttlSec: 0 });
    assert.equal(publisher.store.has(EXTERNAL_STATUS_SESSION), false);
    assert.equal(publisher.store.snapshot().state, null);
    publisher.dispose();
  });

  test('ttlSec 到期只清对应 session，另一个外部 session 不受影响', (t) => {
    const writes: unknown[] = [];
    const publisher = createWorkStatusPublisher({ writeSection: (data) => writes.push(data) });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => {
      publisher.dispose();
      t.mock.timers.reset();
    });

    publisher.applyExternal({
      sessionId: 'session-a',
      sessionName: 'A',
      state: 'working',
      text: 'A 任务',
      ttlSec: 10,
    });
    publisher.applyExternal({
      sessionId: 'session-b',
      sessionName: 'B',
      state: 'compacting',
      text: 'B 任务',
      ttlSec: 20,
    });

    assert.equal(publisher.store.has('session-a'), true);
    assert.equal(publisher.store.has('session-b'), true);

    t.mock.timers.tick(10_000);
    assert.equal(publisher.store.has('session-a'), false, 'A 的 TTL 应先到');
    assert.equal(publisher.store.has('session-b'), true, 'B 不能被 A 的 timer 清掉');
    assert.equal(publisher.store.snapshot().sessionId, 'session-b');

    t.mock.timers.tick(10_000);
    assert.equal(publisher.store.has('session-b'), false);
    assert.equal(writes.length > 0, true);
  });
});
