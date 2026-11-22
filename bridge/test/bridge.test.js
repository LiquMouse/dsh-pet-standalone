import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  createBridge,
  fallbackSessionName,
  isSubagentToolName,
  isToolResultError,
  sessionIdOf,
  sessionTitleOf,
  taskFromTodo,
} from '../index.js';

function rootSession(id, title) {
  return {
    id,
    header: { id, ...(title ? { title } : {}) },
  };
}

function childSession(id, parentSession) {
  return {
    id,
    header: { id, parentSession, origin: 'subagent', delegationDepth: 1 },
  };
}

let seq = 0;
function event(type, data = {}) {
  seq += 1;
  return { type, seq, time: Date.now(), data };
}

function latestFor(posts, sessionId) {
  return posts.filter((payload) => payload.sessionId === sessionId).at(-1);
}

function createMemoryBridge(options = {}) {
  const posts = [];
  const bridge = createBridge({
    transport: {
      async post(payload) {
        posts.push(JSON.parse(JSON.stringify(payload)));
        return true;
      },
    },
    heartbeatMs: 0,
    flushDelayMs: 5,
    terminalMs: 25,
    ttlSec: 60,
    ...options,
  });
  return { bridge, posts };
}

test('session/title、header 与会话 id 前 8 位兜底', () => {
  assert.equal(sessionTitleOf(rootSession('abcdef123456', '前端会话')), '前端会话');
  assert.equal(sessionTitleOf(rootSession('abcdef123456')), null);
  assert.equal(sessionIdOf(rootSession('abcdef123456')), 'abcdef123456');
  assert.equal(
    taskFromTodo({
      data: {
        todos: [
          { status: 'completed', content: '旧' },
          { status: 'in_progress', content: '新任务' },
        ],
      },
    }),
    '新任务',
  );
});

test('approval/asked → waiting，approval/decided 恢复 priorState', async () => {
  const { bridge, posts } = createMemoryBridge();
  const session = rootSession('session-a', '前端会话');

  bridge.handleSessionEvent(session, event('turn/start'));
  bridge.handleSessionEvent(session, event('approval/asked', { id: 'ap-1', toolName: 'pwsh', reason: '需要写文件' }));
  await bridge.flushNow();

  let payload = latestFor(posts, 'session-a');
  assert.equal(payload.state, 'waiting');
  assert.equal(payload.sessionId, 'session-a');
  assert.equal(payload.sessionName, '前端会话');
  assert.match(payload.text, /需要写文件/);
  assert.equal(payload.ttlSec, 60);

  bridge.handleSessionEvent(session, event('approval/decided', { id: 'ap-1', outcome: 'allowed-once' }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'session-a').state, 'thinking');

  await bridge.dispose();
});

test('tool/result 的 message.isError 与 data.error 都识别为错误并短时恢复', async () => {
  assert.equal(isToolResultError({ data: { message: { isError: true } } }), true);
  assert.equal(isToolResultError({ data: { error: { code: 'E_FAIL' } } }), true);
  assert.equal(isToolResultError({ data: { message: { isError: false } } }), false);

  const { bridge, posts } = createMemoryBridge();
  const session = rootSession('session-a', '工具会话');

  bridge.handleSessionEvent(session, event('turn/start'));
  bridge.handleSessionEvent(session, event('tool/call', { name: 'pwsh', callId: 'call-1' }));
  bridge.handleSessionEvent(session, event('tool/result', { callId: 'call-1', message: { isError: true } }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'session-a').state, 'error');

  await delay(80);
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'session-a').state, 'working');

  await bridge.dispose();
});

test('同一 turn 内 tool/result 后 step/start 会重新进入 thinking', async () => {
  const { bridge, posts } = createMemoryBridge();
  const session = rootSession('step-session', '多步会话');

  bridge.handleSessionEvent(session, event('turn/start'));
  bridge.handleSessionEvent(session, event('step/start', { turn: 1, step: 1 }));
  bridge.handleSessionEvent(session, event('tool/call', { name: 'bash', callId: 'call-1' }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'step-session').state, 'working');

  bridge.handleSessionEvent(session, event('tool/result', { callId: 'call-1' }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'step-session').state, 'result');

  bridge.handleSessionEvent(session, event('step/start', { turn: 1, step: 2 }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'step-session').state, 'thinking');

  bridge.handleSessionEvent(session, event('tool/call', { name: 'bash', callId: 'call-2' }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'step-session').state, 'working');

  await bridge.dispose();
});

test('compaction/start → compacting，summary 更新文案，end 恢复 priorState', async () => {
  const { bridge, posts } = createMemoryBridge();
  const session = rootSession('session-a', '压缩会话');

  bridge.handleSessionEvent(session, event('turn/start'));
  bridge.handleSessionEvent(session, event('compaction/start', { id: 'cmp-1' }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'session-a').state, 'compacting');

  bridge.handleSessionEvent(session, event('compaction/summary', { compactionId: 'cmp-1' }));
  await bridge.flushNow();
  assert.match(latestFor(posts, 'session-a').text, /摘要/);

  bridge.handleSessionEvent(session, event('compaction/end', { id: 'cmp-1' }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'session-a').state, 'thinking');

  await bridge.dispose();
});

test('subagent/catalog 进入 subagent，subagent-settled inbox 退出', async () => {
  const { bridge, posts } = createMemoryBridge();
  const parent = rootSession('parent-session', '父会话');

  bridge.handleSessionEvent(parent, event('turn/start'));
  bridge.handleSessionEvent(
    parent,
    event('subagent/catalog', { childId: 'child-1', label: '跑测试', mode: 'continuable' }),
  );
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'parent-session').state, 'subagent');
  assert.match(latestFor(posts, 'parent-session').text, /跑测试/);

  bridge.handleSessionEvent(
    parent,
    event('agent/inbox/spliced', {
      inserted: [
        {
          id: 'notice-1',
          source: { kind: 'subagent-settled', senderSessionId: 'child-1', form: 'notice' },
        },
      ],
    }),
  );
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'parent-session').state, 'thinking');
  assert.deepEqual(bridge.snapshot()[0].subagents, []);

  await bridge.dispose();
});

test('子会话 turn/end 也会从父会话移除子代理', async () => {
  const { bridge, posts } = createMemoryBridge();
  const parent = rootSession('parent-session', '父会话');
  bridge.handleSessionEvent(parent, event('turn/start'));
  bridge.handleSessionEvent(parent, event('subagent/catalog', { childId: 'child-2', label: '后台任务' }));
  bridge.handleSessionEvent(childSession('child-2', 'parent-session'), event('turn/start'));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'parent-session').state, 'subagent');

  bridge.handleSessionEvent(
    childSession('child-2', 'parent-session'),
    event('turn/end', { reason: { kind: 'completed' } }),
  );
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'parent-session').state, 'thinking');
  assert.equal(bridge.snapshot()[0].subagents.length, 0);

  await bridge.dispose();
});

test('多会话交错事件互不覆盖，标题变化只更新对应会话', async () => {
  const { bridge, posts } = createMemoryBridge();
  const a = rootSession('session-a', '前端会话');
  const b = rootSession('session-b', '后端会话');

  bridge.handleSessionEvent(a, event('turn/start'));
  bridge.handleSessionEvent(b, event('turn/start'));
  bridge.handleSessionEvent(a, event('approval/asked', { id: 'ap-a', toolName: 'pwsh', reason: '等待审批' }));
  bridge.handleSessionEvent(b, event('tool/call', { name: 'bash', callId: 'call-b' }));
  await bridge.flushNow();

  assert.equal(latestFor(posts, 'session-a').state, 'waiting');
  assert.equal(latestFor(posts, 'session-b').state, 'working');

  bridge.handleSessionEvent(a, event('session/title', { title: '新的前端标题' }));
  bridge.handleSessionEvent(a, event('todo/write', { todos: [{ status: 'in_progress', content: '跑测试' }] }));
  await bridge.flushNow();

  assert.equal(latestFor(posts, 'session-a').sessionName, '新的前端标题');
  assert.equal(latestFor(posts, 'session-a').text, '跑测试');
  assert.equal(latestFor(posts, 'session-a').state, 'waiting');
  assert.equal(latestFor(posts, 'session-b').state, 'working');

  bridge.handleSessionEvent(b, event('turn/end', { reason: { kind: 'aborted' } }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'session-b').state, null);
  assert.equal(latestFor(posts, 'session-a').state, 'waiting');

  await bridge.dispose();
});

test('turn 结束清条目后，下一轮仍保留会话标题（不再退回 session-）', async () => {
  const { bridge, posts } = createMemoryBridge();
  const id = 'session-31f16a2b-c776-44a1-a733-86e5e3fd9abb';
  const session = rootSession(id);

  bridge.handleSessionEvent(session, event('turn/start'));
  bridge.handleSessionEvent(session, event('session/title', { title: '前端会话' }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, id).sessionName, '前端会话');

  // 一轮结束：条目被清掉（标题不该跟着消失）
  bridge.handleSessionEvent(session, event('turn/end', { reason: { kind: 'aborted' } }));
  await bridge.flushNow();
  assert.deepEqual(bridge.snapshot(), [], 'aborted 后条目应被清空');

  // 下一轮：条目重建，标题仍在
  bridge.handleSessionEvent(session, event('turn/start'));
  await bridge.flushNow();
  assert.equal(latestFor(posts, id).state, 'thinking');
  assert.equal(latestFor(posts, id).sessionName, '前端会话');
  assert.equal(bridge.snapshot()[0].sessionName, '前端会话');

  await bridge.dispose();
});

test('session-<uuid> 的兜底名不是毫无意义的 "session-"', async () => {
  assert.equal(fallbackSessionName('session-31f16a2b-c776-44a1-a733-86e5e3fd9abb'), '31f16a2b');
  assert.equal(fallbackSessionName('2959f0a5-286a-4647-bdbf-ea07bab3630d'), '2959f0a5');
  assert.equal(fallbackSessionName(''), 'unknown');

  const { bridge, posts } = createMemoryBridge();
  const id = 'session-31f16a2b-c776-44a1-a733-86e5e3fd9abb';
  bridge.handleSessionEvent(rootSession(id), event('turn/start'));
  await bridge.flushNow();
  assert.equal(latestFor(posts, id).sessionName, '31f16a2b', '标题未到时也要给出可读的兜底名');
  await bridge.dispose();
});

test('dispose 清空全部会话并停止接收事件', async () => {
  const { bridge, posts } = createMemoryBridge();
  bridge.handleSessionEvent(rootSession('session-a', 'A'), event('turn/start'));
  bridge.handleSessionEvent(rootSession('session-b', 'B'), event('turn/start'));
  await bridge.flushNow();

  await bridge.dispose();
  const clears = posts.filter((payload) => payload.state === null);
  assert.deepEqual(clears.map((payload) => payload.sessionId).sort(), ['session-a', 'session-b']);
  assert.deepEqual(bridge.snapshot(), []);

  const before = posts.length;
  bridge.handleSessionEvent(rootSession('session-c', 'C'), event('turn/start'));
  await bridge.flushNow();
  assert.equal(posts.length, before);
});

test('agent/status=idle 会清掉遗漏 turn/end 的 working 状态', async () => {
  const { bridge, posts } = createMemoryBridge({ agentIdleGraceMs: 10 });
  const session = rootSession('idle-session', '空闲会话');

  bridge.handleSessionEvent(session, event('turn/start'));
  bridge.handleSessionEvent(session, event('tool/call', { name: 'bash', callId: 'call-idle' }));
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'idle-session').state, 'working');

  bridge.handleAgentStatus({ agent: { session: { header: { id: 'idle-session' } } }, status: 'idle' });
  await delay(40);
  await bridge.flushNow();

  assert.equal(latestFor(posts, 'idle-session').state, null);
  assert.deepEqual(bridge.snapshot(), []);
  await bridge.dispose();
});

test('agent idle 不会误清等待审批/压缩中的状态', async () => {
  const { bridge, posts } = createMemoryBridge({ agentIdleGraceMs: 10 });
  const session = rootSession('waiting-session', '等待会话');

  bridge.handleSessionEvent(session, event('turn/start'));
  bridge.handleSessionEvent(session, event('approval/asked', { id: 'ap', toolName: 'pwsh', reason: '等确认' }));
  bridge.handleAgentStatus({ agent: { session: { header: { id: 'waiting-session' } } }, status: 'idle' });
  await delay(40);
  await bridge.flushNow();

  assert.equal(latestFor(posts, 'waiting-session').state, 'waiting');
  await bridge.dispose();
});

test('agent/disposed 立即清空对应会话', async () => {
  const { bridge, posts } = createMemoryBridge();
  const session = rootSession('disposed-session', '销毁会话');
  bridge.handleSessionEvent(session, event('turn/start'));
  await bridge.flushNow();

  bridge.handleAgentDisposed({ agent: { session: { header: { id: 'disposed-session' } } } });
  await bridge.flushNow();
  assert.equal(latestFor(posts, 'disposed-session').state, null);
  assert.deepEqual(bridge.snapshot(), []);
  await bridge.dispose();
});

test('目标 HTTP 服务不可用时只退避重试，不阻塞事件回调', async () => {
  const bridge = createBridge({
    baseUrl: 'http://127.0.0.1:65534',
    autoDiscover: false,
    requestTimeoutMs: 80,
    retryBaseMs: 50,
    retryMaxMs: 50,
    heartbeatMs: 0,
    flushDelayMs: 0,
  });

  const started = Date.now();
  bridge.handleSessionEvent(rootSession('offline-session', '离线'), event('turn/start'));
  await bridge.flushNow();
  assert.ok(Date.now() - started < 1_500);

  await bridge.dispose();
});

test('真实 mock HTTP 服务收到正确路径与会话载荷', async () => {
  const captured = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      captured.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  const bridge = createBridge({
    baseUrl: `http://127.0.0.1:${port}`,
    autoDiscover: false,
    heartbeatMs: 0,
    flushDelayMs: 0,
    ttlSec: 60,
  });

  try {
    bridge.handleSessionEvent(rootSession('http-session', 'HTTP 会话'), event('turn/start'));
    await bridge.flushNow();
    assert.equal(captured.length, 1);
    assert.equal(captured[0].method, 'POST');
    assert.equal(captured[0].url, '/dsh-pet-ng-7340/work-status');
    assert.equal(captured[0].body.sessionId, 'http-session');
    assert.equal(captured[0].body.sessionName, 'HTTP 会话');
    assert.equal(captured[0].body.state, 'thinking');
    assert.equal(captured[0].body.ttlSec, 60);
  } finally {
    await bridge.dispose();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('普通事件在 flush 前按会话合并，不逐个发请求', async () => {
  const { bridge, posts } = createMemoryBridge({ flushDelayMs: 100 });
  const session = rootSession('burst-session', '高频会话');

  bridge.handleSessionEvent(session, event('turn/start'));
  for (let index = 0; index < 10; index += 1) {
    bridge.handleSessionEvent(session, event('tool/call', { name: `tool-${index}`, callId: `call-${index}` }));
  }
  bridge.handleSessionEvent(session, event('todo/write', { todos: [{ status: 'in_progress', content: '最后一步' }] }));
  await bridge.flushNow();

  assert.equal(posts.length, 1);
  assert.equal(posts[0].state, 'working');
  assert.equal(posts[0].text, '最后一步');

  await bridge.dispose();
});

test('子代理工具名判定兼容历史命名', () => {
  assert.equal(isSubagentToolName('subagent'), true);
  assert.equal(isSubagentToolName('subagent/subagent_fork'), true);
  assert.equal(isSubagentToolName('bash'), false);
});
