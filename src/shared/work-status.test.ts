/**
 * 客户端工作状态叶子解析：新档位只追加、旧叶子仍可读、多会话元信息透传。
 *
 * 跑法：node --experimental-strip-types --test src/shared/work-status.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { toWorkStatus, WORK_STATUS_INDEX, WORK_STATUS_STATES } from './work-status.ts';

describe('shared/work-status', () => {
  test('8 个档位的索引保持旧 6 档不变，新档追加到末尾', () => {
    assert.deepEqual(
      [...WORK_STATUS_STATES],
      ['thinking', 'working', 'result', 'waiting', 'success', 'error', 'compacting', 'subagent'],
    );
    assert.deepEqual(WORK_STATUS_INDEX, {
      thinking: 0,
      working: 1,
      result: 2,
      waiting: 3,
      success: 4,
      error: 5,
      compacting: 6,
      subagent: 7,
    });
  });

  test('解析新档位与 sessionId/sessionName/kind', () => {
    assert.deepEqual(
      toWorkStatus({
        state: 'compacting',
        task: '压缩上下文',
        sessionId: 's-1',
        sessionName: '前端会话',
        kind: 'compaction',
      }),
      {
        state: 'compacting',
        task: '压缩上下文',
        sessionId: 's-1',
        sessionName: '前端会话',
        kind: 'compaction',
      },
    );
  });

  test('旧快照（只有 state/task）仍能解析，未知状态回落空闲', () => {
    assert.deepEqual(toWorkStatus({ state: 'working', task: null }), { state: 'working', task: null });
    assert.deepEqual(toWorkStatus({ state: 'busy', task: 'x' }), { state: null, task: 'x' });
    assert.equal(toWorkStatus(null), null);
  });
});
