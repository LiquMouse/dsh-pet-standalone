# dsh-pet-ng-bridge

dsh-tui 的宿主侧 Cordis 插件：监听 DSH 的 `session/event`，把**每个会话**的工作状态通过本机
HTTP 推送到 dsh-pet-ng 桌宠。

通信方向只有一条：

```text
dsh-tui 进程（本插件，HTTP 客户端）
        │  POST /dsh-pet-ng-7340/work-status
        ▼
127.0.0.1:<dsh-pet-ng 实际端口>
        │
        ▼
dsh-pet-ng 桌面宠物
```

插件不新增监听端口，不使用浏览器 API，不依赖 React，也不注入 `webServer` /
`connection` / `llm` / `credentials` 等与桥接无关的宿主服务。

## 目录与 bundle 契约

```text
bridge/
├─ package.json       # 完整包（name/version/type/main/exports）
├─ cordis.patch.yml   # DSH bundle 插入自己的宿主行
├─ index.js           # Cordis 入口：export const name / export function apply(ctx)
├─ README.md
└─ test/
   └─ bridge.test.js  # node:test 单测 + mock HTTP 集成测试
```

`package.json` 里已经声明：

```json
{
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  }
}
```

所以它既能手动作为本地依赖加载，也能被创造模式的 `plugin_manager` 当成合法 bundle 安装。
不要把入口改成裸 `.mjs` 文件。

## 安装到 dsh-tui profile

### 手动安装

1. 在 dsh-tui profile 根目录把本目录加入依赖：

   ```sh
   # pnpm profile
   pnpm add file:<dsh-pet-standalone 仓库路径>/bridge
   ```

   或手动在 profile 的 `package.json` 中写：

   ```jsonc
   {
     "dependencies": {
       "dsh-pet-ng-bridge": "file:<dsh-pet-standalone 仓库路径>/bridge",
     },
   }
   ```

2. 把包名加入同一份 `package.json` 的 bundle 列表：

   ```jsonc
   {
     "dsh": {
       "profile": {
         "bundles": ["@deepseek-ai/dsh-base", "@deepseek-harness-tui/dsh-tui", "dsh-pet-ng-bridge"],
       },
     },
   }
   ```

3. 重启 dsh-tui。插件只监听 `session/event` 与可选 `agent/error`，不会启动 UI。

### 用 plugin_manager 安装

创造模式的 `plugin_manager` 可以直接安装本地 bridge bundle。安装后确认 profile 的实际依赖与
bundle 列表里都有 `dsh-pet-ng-bridge`；HMR 开启时通常无需重启，否则重启一次 dsh-tui。

## 目标地址与端口发现

- 默认从 `http://127.0.0.1:7340` 开始。
- dsh-pet-ng 的端口被占用时会向后顺延；bridge 探测 `7340..7364` 的 `/health`，匹配到
  `dsh-petNG` 后才开始发状态。扫描上限与 dsh-pet-ng 自身的 `PORT_SCAN_LIMIT` 一致。
- 可用环境变量显式指定实际地址：

  ```sh
  DSH_PET_NG_URL=http://127.0.0.1:7350 dsh-tui
  ```

- 显式配置时只访问该地址，不再扫描其他端口。
- 只接受回环地址（`127.0.0.0/8` / `localhost` / `::1`）；公网地址、带用户名密码的 URL
  会直接拒绝，插件不会向外部主机发起请求。
- 服务暂时不可用（没启动、重启中、端口换了）时，请求失败只做退避重试，事件回调不会等待网络；
  新的状态会覆盖旧待发状态，不会积压每个原始事件。

## 状态协议

bridge 只更新对应 session，不自己把多个会话聚合成一个全局状态；最终优先级与展示由
dsh-pet-ng 的 `WorkStatusStore` 决定。这样多个 dsh-tui 进程同时运行时也能正确合并。

每次请求体：

```json
{
  "sessionId": "唯一会话 id",
  "sessionName": "会话显示名",
  "state": "working",
  "text": "可选文案",
  "ttlSec": 75
}
```

- `state`：`thinking` / `working` / `result` / `waiting` / `success` / `error` /
  `compacting` / `subagent`，或 `null`（只清空该 session）。
- `sessionName`：优先取 `session/title` 或 session header 的标题；取不到时用 session id
  前 8 位（形如 `session-<uuid>` 的 id 会先剥掉 `session-` 前缀，避免兜底成毫无意义的
  `session-`）。标题变化会更新。
- 标题缓存**跨轮次保留**：DSH 对每个会话只发一次 `session/title`，而状态条目会在每轮结束时
  被清掉；若标题跟着条目一起删，第二轮起就只能显示 id 兜底（现象：`session-：…`）。
  只有 `session/disposed` / `agent/disposed` 才丢弃标题，缓存上限 512 条、按插入顺序淘汰。
- `text`：事件相关的短文案；没有时回落桌宠配置里的档位文案。
- `ttlSec`：bridge 默认 75 秒，活跃 session 每 25 秒心跳刷新一次。
- 显式清空时发 `state: null` + `ttlSec: 0`。

> 桌宠端需要支持带 `sessionId` / `sessionName` 的 P2 协议，以及 `compacting` /
> `subagent` 两个追加档位。如果本地还是只有全局 6 档的旧接收端，请先完成
> dsh-pet-ng 的多会话 `/work-status` 改造，再启用本插件。

## 事件映射

| DSH 事件                                         | bridge 行为                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| `turn/start`                                     | `thinking`；清空上一轮文案；有活跃子代理时进入 `subagent`           |
| `step/start`                                     | 同一 turn 内重新思考 → `thinking`（工具返回后继续下一步时恢复思考） |
| `tool/call` 普通工具                             | `working`，记录工具名                                               |
| `tool/call` + `ask_user_question`                | `waiting`，文案取问题文本                                           |
| `approval/asked`                                 | `waiting`，记录 `reason` / `toolName`                               |
| `approval/decided`                               | 恢复审批前的状态；有活跃子代理则回到 `subagent`                     |
| `tool/result` 正常                               | `result`；有活跃子代理时保持 `subagent`                             |
| `tool/result` + `data.error` / `message.isError` | 短时 `error`（4 秒），随后恢复之前的进行中状态                      |
| `compaction/start`                               | `compacting`                                                        |
| `compaction/summary`                             | 更新文案为“正在生成摘要”                                            |
| `compaction/end`                                 | 恢复压缩前状态；有活跃子代理则回到 `subagent`；带 error 时短时错误  |
| `subagent/catalog`                               | 登记 `childId` / `label` / `mode`，进入 `subagent`                  |
| `tool/call` + `subagent/subagent_fork`           | 先登记子代理；没有更高状态时进入 `subagent`                         |
| `agent/inbox/spliced` 的 `subagent-settled`      | 按 `senderSessionId` 移除对应子代理                                 |
| 子会话 `turn/end` / `session/disposed`           | 从父会话移除对应子代理                                              |
| `turn/end completed`                             | 短时 `success`（4 秒）后清空该 session                              |
| `turn/end error/max-tokens/timeout`              | 短时 `error`（4 秒）后清空                                          |
| `turn/end aborted` / 其他未知结束原因            | 立即清空该 session                                                  |
| `todo/write`                                     | 更新该 session 的当前任务文案，不切档位                             |
| 长时间无事件                                     | 发 `{sessionId, state: null}`；`waiting` 的空闲阈值更长             |

插件还监听 `agent/status` / `agent/disposed` 作为生命周期兜底：即使 `turn/end` 因插件重载或事件顺序
漏掉，agent 进入 idle 后也不会让宠物永久停在「干活」。

普通事件（`tool/result`、`todo/write`、`assistant/message` 等）按 session 在 75ms 窗口内合并；
审批、工具错误、压缩边界、子代理目录和回合结束会立即发送。token 级增量不会发请求。

## 测试

```sh
cd bridge
npm test
npm run check
```

测试不要求 dsh-pet-ng 真的启动：

- 状态机单测覆盖审批、两种工具错误形状、压缩、子代理进入/退出、agent idle/disposed 兜底、
  多会话交错、dispose、高频事件合并；
- 集成测试启动本机 mock HTTP 服务，断言请求路径、JSON 载荷和动态端口配置；
- 离线测试确认服务不可用时 `flushNow()` 快速返回、只安排退避重试。

在真实 dsh-tui 中手工验收时，至少同时开两个会话：

1. A 触发审批，B 正常跑工具 → 桌宠显示等待，且 B 的状态不被 A 的全局覆盖；
2. A 审批通过，B 继续工作 → A 回到工作/思考，B 不受影响；
3. A 工具报错 → 短时错误后回到原状态；
4. 触发上下文压缩 → `compacting`；
5. 开子代理 → `subagent`，结束后父会话状态回落；
6. 结束一个会话 → 显示按优先级回落到另一个活跃会话；
7. 关闭再启动 dsh-pet-ng → 插件不崩溃，恢复后自动重连并发送最新状态。

## 安全边界

- bridge 只作为 HTTP 客户端访问回环地址，不监听任何端口。
- 不接受 `0.0.0.0`、局域网 IP 或公网 URL。
- 桌宠 `/work-status` 本身无鉴权但只绑定 loopback；不要把该端口转发到公网。
