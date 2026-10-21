# dsh-pet-standalone 工作区智能体指南

本文件是本仓库后续改造的最高优先级说明。除非用户明确改变目标，任何接手本工作区的智能体都应先阅读本文件，再读：

- `README.md`
- `API.md`
- `src/core/work-status.ts`
- `src/core/work-status-publisher.ts`
- `src/api/router.ts`
- `src/api/host.ts`
- `src/desktop/sprite.js`
- `src/desktop/renderer.js`
- `src/desktop/index.html`
- `src/shared/fonts.ts`

---

## 1. 项目现状与工作区事实

本仓库是 `luoqingciya/dsh-pet-ng` 的 fork：

```text
仓库：git@github.com:LiquMouse/dsh-pet-standalone.git
本地：D:/dsh-pet-standalone
```

当前版本为 `dsh-pet-ng 1.0.2`，它已经是**独立 Electron 桌宠应用**，不依赖 DSH：

- 自带 Electron 主进程、桌面窗口、本地 HTTP 服务、设置页、托盘。
- 默认本地服务：`127.0.0.1:7340`，端口被占用会顺延。
- 对外 API 前缀：`/dsh-pet-ng-7340`。
- 已有 6 档工作状态灯接口：
  - `POST /dsh-pet-ng-7340/work-status`
  - 状态：`thinking` / `working` / `result` / `waiting` / `success` / `error`
  - 支持 `text` 和 `ttlSec`
- 当前外部状态写入固定到一个内部 session id：`dsh-pet-ng-external`。

同时注意：**当前实际运行环境是 dsh-tui，不是浏览器 Web 客户端。**  
DSH 侧不能依赖 `dsh.client`、浏览器 DOM、React 页面或 `window.__ModuleLoader__`。桥接逻辑必须做成 dsh-tui 可加载的**宿主侧 Cordis 小插件**。

---

## 2. 总目标（按优先级）

### P0：建立 DSH ↔ dsh-pet-ng 的状态桥

在 dsh-tui 侧安装一个轻量宿主插件，把 DSH 会话事件推送到 dsh-pet-ng 已有的本地 HTTP 服务。

通信方向只能是：

```text
dsh-tui 宿主插件
      │ HTTP POST，仅作为客户端
      ▼
dsh-pet-ng 已有 127.0.0.1:7340
      │
      ▼
Electron 桌宠
```

硬要求：

- 不增加新的监听端口。
- 不要求浏览器。
- 不把桥接插件写成 web client plugin。
- 桥接插件只依赖 Node/Cordis 能力，不依赖 React。
- 默认从 `http://127.0.0.1:7340` 连接；支持通过 `DSH_PET_NG_URL` 环境变量覆盖。
- dsh-pet-ng 端口可能顺延；桥接插件应探测 `/health` 或允许配置实际端口，不能只假设 7340。
- 不允许向公网监听，只访问 `127.0.0.1`。

### P1：增加 DSH 工作状态

在现有 6 档之外，至少增加：

- `compacting`：上下文压缩中
- `subagent`：子代理运行中

并保持旧的 6 个状态不变，**新状态追加到枚举末尾**，不要重排旧索引：

```text
0 thinking
1 working
2 result
3 waiting
4 success
5 error
6 compacting
7 subagent
```

允许把 `subagent` 作为“当前有子代理活动”的展示状态；也可以同时让 `working` 保留父任务状态，但必须保证 UI 能看出有子代理。具体采用哪种方式，由实现者在测试中固定并写入文档。

### P2：多会话聚合

必须按 session 聚合，不能像当前 `work-status` 一样固定写入 `dsh-pet-ng-external`。

每个状态写入都必须携带：

```json
{
  "sessionId": "唯一会话 id",
  "sessionName": "会话显示名",
  "state": "working",
  "text": "可选文案",
  "ttlSec": 60
}
```

`sessionName` 的要求：

- 优先使用 DSH `session/title` 或 session header 中可用的标题；
- 没有标题时使用 session id 前 8 位；
- 同一 session 的 title 变化时更新；
- 多会话同时活跃时，最终展示必须能看出当前展示的是哪个 session。

### P3：最后再改形象、动画、字体

视觉和素材改造放在最后，避免与状态协议同时改动导致不可排查。要求见第 8 节。

---

## 3. 桥接插件设计

### 3.1 代码位置

在仓库中新增：

```text
bridge/
├─ package.json
├─ cordis.patch.yml   # 仅当 bridge 要作为可安装 bundle 时必须
├─ index.js
└─ README.md
```

要求：

- `package.json` 必须是**完整包**，至少包含 `name`、`version`、`type: "module"`、`main` 或 `exports`。
- 不要在 DSH profile 里使用裸 `.mjs` 文件作为插件入口；此前已踩过“最近 package.json 缺 version 导致请求扩展失败”的坑。
- 推荐包名：`dsh-pet-ng-bridge`。
- 入口导出：

```js
export const name = 'dsh-pet-ng-bridge';

export function apply(ctx) {
  // ctx.on('session/event', ...)
}
```

如果希望用 DSH 的 `plugin_manager` 安装/启用 bridge，则 bridge 必须是一个**合法 DSH bundle**：

- `package.json` 增加：
  ```json
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  }
  ```
- `cordis.patch.yml` 插入 bridge 自己的宿主行，例如：
  ```yaml
  - insert:
      - id: dsh-pet-ng-bridge
        name: 'dsh-pet-ng-bridge'
  ```
- `id` 必须全局唯一，建议等于包名。
- 只有普通 `package.json` 而没有 `dsh.bundle.patch` 的本地包，`plugin_manager` 会按 `not-bundle` 处理，不能当成 bundle 启用。

### 3.2 事件监听

桥接插件使用：

```js
ctx.on('session/event', (session, event) => {
  // session.header.id
  // event.type / event.seq / event.time / event.data
});
```

可选监听：

```js
ctx.on('agent/error', ...)
```

不要注入 `webServer`、`connection`、`llm`、`credentials` 等与桥接无关的服务。  
桥接插件在 dsh-tui 内应是纯宿主侧监听器，不启动 UI。

### 3.3 状态维护

按 `sessionId` 维护：

```js
Map<sessionId, {
  sessionId,
  sessionName,
  state,
  text,
  seq,
  updatedAt,
  lastEventAt,
  terminalUntil,
  activeSubagents: Map<childId, { label, startedAt }>,
  compacting: boolean,
  priorState: string | null
}>
```

桥接插件只更新对应 session，不要自己对所有 session 做最终展示聚合；最终聚合交给 dsh-pet-ng 的 `WorkStatusStore`。这样多个 dsh-tui 进程同时运行时也能正确合并。

### 3.4 发送策略

必须做节流和心跳：

- 关键状态变化立即发送：
  - `approval/asked`
  - `approval/decided`
  - `tool/result` 错误
  - `compaction/start`
  - `compaction/end`
  - `subagent/catalog`
  - `turn/end`
- 普通 `tool/result`、`todo/write`、`assistant/message` 可在 50–100ms 内合并。
- 活跃 session 每 20–30 秒发送一次心跳，并刷新对应 `ttlSec`。
- 不要每个原始事件都发请求，不要发送 token 级增量。
- 使用 keep-alive 或复用 HTTP 连接。
- 插件 `dispose` 时尽量清空自己管理的 session；崩溃场景由 TTL 兜底。

### 3.5 DSH 事件映射

| DSH 事件                                                | 目标状态 / 动作                         |
| ------------------------------------------------------- | --------------------------------------- |
| `turn/start`                                            | `thinking`                              |
| `tool/call`、普通工具                                   | `working`，记录工具名                   |
| `tool/call`、`name=ask_user_question`                   | `waiting`                               |
| `approval/asked`                                        | `waiting`，记录 `reason` / `toolName`   |
| `approval/decided`                                      | 回到 `working` 或 `thinking`            |
| `tool/result` 正常                                      | `result`                                |
| `tool/result` 且 `data.error` 或 `data.message.isError` | `error`，短时展示后恢复                 |
| `compaction/start`                                      | `compacting`                            |
| `compaction/summary`                                    | 可更新文案“正在生成摘要”                |
| `compaction/end`                                        | 恢复之前的 `priorState`                 |
| `compaction/end` 有 `error`                             | `error`                                 |
| `subagent/catalog`                                      | 登记 `childId`、`label`、`mode`         |
| `tool/call`、`name=subagent/subagent_fork`              | 登记子代理；无更高状态时进入 `subagent` |
| `agent/inbox/spliced` 的 finished 文本                  | 移除对应 childId                        |
| 子会话 `turn/end` / 子会话空闲                          | 移除对应子代理                          |
| `turn/end completed`                                    | `success`，短时                         |
| `turn/end error/max-tokens/timeout`                     | `error`，短时                           |
| `turn/end aborted`                                      | 清空该 session 状态                     |
| `todo/write`                                            | 更新该 session 的 `text`                |
| 长时间无事件                                            | 发 `{ sessionId, state: null }`         |

说明：

- `approval/decided` 本身不是新的工作事件；必须结合当前 session 状态恢复。
- 工具报错是**瞬时错误**，不要永久覆盖其他 session 的 `working`；建议 `error` 存活 3–5 秒或由下一次事件覆盖。
- `compaction/start` / `compaction/end` 是真实 DSH 事件；不要用“文件多久没变”硬猜压缩。
- 子代理没有单一的 `subagent/start` 事件，必须组合 `subagent/catalog`、`tool/call`、`agent/inbox/spliced` 和子会话状态。
- 空闲阈值对 `waiting` 应更长；不要让审批等待被 30 秒超时误清。

### 3.6 创造模式与安装方式

DSH 的 `cordis` preset 是「创造模式」，它提供：

- 标准模式已有的工具；
- 运行时检查能力；
- 插件实验工具；
- 默认启用 `plugin_manager` 工具（其他 preset 默认关闭）。

但创造模式**不是插件开发的硬性前提**。它不会替你写插件代码，也不是插件 API / patch 格式的唯一来源。插件开发的事实来源仍然是：

- 本仓库源码；
- DSH 包 README 与 API；
- `cordis.patch.yml` / DSH bundle 契约；
- 实际加载和运行日志。

推荐做法：

1. **不要为了写代码先切创造模式。**
   标准模式就足够编辑仓库、写测试、跑 `node --check`、执行 `npm run typecheck`。

2. **需要自动化安装/启用/检查 profile 时再用创造模式。**
   `plugin_manager` 可以安装、查看、启用、禁用、移除 bundle，并在 HMR 开启时即时应用；但每次操作需要 `danger-full-access` 或逐次审批，且会影响整个 profile 的所有会话。

3. **手动安装路径也可以。**
   在 dsh-tui profile 的 `package.json` 里加入本地依赖，并在 `cordis.patch.yml` 插入 bridge 行，重启 TUI。这条路径不需要创造模式。

4. **创造模式不能编辑 agent preset 组成。**
   它可以管理 profile 插件，但不是用来修改 preset 名单的工具。

5. **对 bridge 这种小型宿主插件，优先手动安装 + 标准模式开发。**
   只有当你希望智能体使用 `plugin_manager` 做安装/运行时检查时，才切到创造模式。

禁止把“创造模式”当成绕过包结构、版本号、bundle patch 或 profile 加载规则的工具。

---

## 4. dsh-pet-ng 接收端改造

### 4.1 扩展 ExternalWorkStatusInput

修改文件：

- `src/core/work-status.ts`
- `src/core/work-status-publisher.ts`
- `src/api/router.ts`
- `src/shared/work-status.ts`
- `openapi.yaml`
- `API.md`

请求体新增：

```ts
interface ExternalWorkStatusInput {
  sessionId: string | null; // null/缺省 = 兼容旧的全局状态灯
  sessionName: string | null;
  state: HostWorkStatusState | null;
  text: string | null;
  ttlSec: number;
}
```

兼容性要求：

- 不传 `sessionId` 时，仍使用旧的 `EXTERNAL_STATUS_SESSION`，旧脚本继续工作。
- 传 `sessionId` 时，使用对应 session 独立存取。
- `state:null` + `sessionId`：只清该 session。
- `state:null` 且没有 `sessionId`：清空外部状态灯会话。
- `text` 为空时回落到该 session 的档位文案。

### 4.2 WorkStatusStore 扩展

`WorkStatusStore` 已经按 session 存 `state` / `seq` / `task`。在其上增加：

- `sessionName`
- 可选 `kind` 或 `detail`（如 `approval` / `tool-error` / `compaction` / `subagent`）
- `updatedAt`（用于同优先级比较）
- 清空单 session 的方法
- 清空全部 external session 的方法

`WorkStatusSnapshot` 增加可选字段：

```ts
{
  state: HostWorkStatusState | null;
  task: string | null;
  sessionId?: string | null;
  sessionName?: string | null;
}
```

不要破坏现有 `{ state, task }` 消费端；新增字段必须可选。

### 4.3 多会话聚合优先级

在现有优先级上扩展：

```text
waiting     100
error        90
compacting   80
subagent     70
working      60
thinking     50
result       40
success      30
```

要求：

- 同优先级按 `updatedAt` / `seq` 取最新。
- `success` / `error` 是短时终态，默认 3–10 秒后清理。
- 一个 session 的 `success` 不得压过一个 session 的 `working`。
- 一个 session 清空后，自动回落到其他活跃 session。
- 展示 `task` 和 `sessionName` 必须来自同一个 session。
- 文本建议格式：
  - 单活跃 session：`会话名：任务文本`
  - 多活跃 session：`N 个会话运行中 · 最近：会话名`
  - 具体格式实现后写测试固定。

### 4.4 TTL

当前 publisher 只有一个 `externalClearTimer`。要改为：

```ts
Map<sessionId, ReturnType<typeof setTimeout>>;
```

每个 session 的 TTL 独立计时，`dispose()` 时清理全部 timer。心跳会重置对应 session 的 TTL。

### 4.5 端点和 openapi

更新：

- `POST /dsh-pet-ng-7340/work-status`
- `GET /dsh-pet-ng-7340/state`
- `GET /openapi.yaml` 中的 schema
- `API.md` 示例

示例：

```bash
curl -s -X POST http://127.0.0.1:7340/dsh-pet-ng-7340/work-status \
  -H 'content-type: application/json' \
  -d '{
    "sessionId":"session-a",
    "sessionName":"前端会话",
    "state":"working",
    "text":"正在跑测试",
    "ttlSec":60
  }'
```

---

## 5. 多会话场景必须覆盖的测试

### 5.1 单元测试

在 `src/core/work-status.test.ts`、`work-status-publisher` 相关测试中增加：

1. A=waiting，B=working → 展示 waiting。
2. A=error，B=working → 展示 error，错误过期后回到 working。
3. A=success，B=working → 展示 working，不展示 success。
4. A=compacting，B=working → 展示 compacting。
5. A=subagent，B=thinking → 展示 subagent。
6. A=success 后 A 被清空，B 仍有 thinking → 展示 thinking。
7. 两个同优先级 session → 最近更新者获胜。
8. 两个不同 session 的 task 不串台。
9. 旧客户端不传 `sessionId` → 行为与修改前一致。
10. `ttlSec` 到期只清对应 session。

### 5.2 桥接插件测试

至少覆盖：

- `approval/asked` → waiting；
- `tool/result` 的 `message.isError` 和 `data.error` 都识别为 error；
- `compaction/start/end` → compacting / priorState；
- `subagent/catalog` + finished inbox → 子代理进入/退出；
- 多 session 交错事件不互相覆盖；
- plugin dispose 清空全部 session；
- 目标 HTTP 服务不可用时只退避重试，不阻塞 DSH 事件循环。

### 5.3 手工验收

在真实 dsh-tui 中同时开两个会话：

1. A 触发审批，B 正常跑工具 → 宠物显示等待；
2. A 审批通过，B 继续工作 → 宠物回到工作；
3. A 工具报错 → 宠物短暂显示错误，不永久卡住；
4. 触发上下文压缩 → 显示 compacting 或对应文案；
5. 开子代理 → 显示 subagent/子代理文案；
6. 两个会话一先一后结束 → 状态按优先级回落；
7. 关闭一个会话 → 另一个会话状态接管；
8. 关闭 dsh-pet-ng → 插件不崩溃，只是重试；
9. 重新启动 dsh-pet-ng → 状态恢复或自动重连。

---

## 6. 端口与部署约束

- dsh-pet-ng 默认服务：`127.0.0.1:7340`。
- 端口被占用时应用会顺延；桥接插件必须能读 `/health` 或通过 `DSH_PET_NG_URL` 配置实际端口。
- 不新增监听端口。桥接插件只做 HTTP 客户端。
- 不要使用 `0.0.0.0` 或公网地址。
- dsh-pet-ng 的 `/work-status` 无鉴权但只监听 loopback；不要把该端口转发到公网。
- 若未来需要双向流，优先考虑 named pipe / local socket，而不是再加一个 HTTP server。

---

## 7. 写入位置与实现顺序

严格按以下顺序提交/验证，不要同时改视觉和协议：

1. **协议与状态模型**
   - 扩展 `work-status` 输入；
   - 扩展 `WorkStatusStore`；
   - 多会话聚合；
   - 测试、openapi、API.md。

2. **桥接插件**
   - `bridge/` 包；
   - dsh-tui 安装说明；
   - 事件映射、节流、心跳、TTL、重连；
   - 用 mock HTTP 服务做单测。

3. **真实 DSH 集成**
   - 在 dsh-tui profile 安装插件；
   - 验证多会话；
   - 验证审批、错误、压缩、子代理、空闲；
   - 记录实际安装路径和启动方法。

4. **形象与动画**
   - 导入像素鲸娘 22 个动作；
   - 改配置、logo、权重；
   - 验证透明 WebM 和所有动作可达。

5. **字体与切帧修复**
   - GNU Unifont；
   - 去除淡入淡出；
   - 首帧确认后再交换视频层，修复闪烁。

---

## 8. 形象、动画、字体、切帧

### 8.1 像素鲸娘素材

来源：

```text
https://dshtui.com/pets/whale-girl-emoji/
```

要求：

- 下载 22 个动作 GIF；
- 转为透明底 VP9-alpha WebM；
- 统一 640×360、24fps；
- 文件名建议 `鲸娘-<动作名>.webm`；
- 动画名称和配置引用必须完全一致；
- 待机池只保留一个：`鲸娘-待机眨眼`；
- 其他动作按用途映射到 turn / drag / clicks / moves / categories / events；
- 在 `assets/config.jsonc`（或用户数据覆盖层）中更新动画池；
- 生成新的 `assets/logo.png`；
- 不要保留“待机池几十个动作”的旧配置。

### 8.2 字体

当前 dsh-pet-ng 的字体机制：

- `font.family` 只接受预设 id；
- 预设定义在 `src/shared/fonts.ts`；
- host 侧有自包含白名单副本：`src/core/config.ts` 的 `FONT_FAMILY_SET`；
- `src/desktop/renderer.js` 当前注入的是 `ShangshouSoftCandy` 的 `@font-face`。

目标：所有桌宠 UI 字体使用 GNU Unifont。

实现要求：

1. 将 `unifont-18.0.01.otf` 放入 `assets/fonts/`；
2. 在 `src/core/http.ts` 的 MIME 映射增加 `.otf`；
3. 在 `src/shared/fonts.ts` 增加预设：
   ```ts
   { id: 'unifont', stack: '"GNUUnifont","Microsoft YaHei",sans-serif' }
   ```
4. 同步 `src/core/config.ts` 的 `FONT_FAMILY_SET`；
5. 在 `src/desktop/renderer.js` 注入：
   ```css
   @font-face {
     font-family: 'GNUUnifont';
     src: url('<BASE>/font/unifont-18.0.01.otf') format('opentype');
   }
   ```
6. 将 `DEFAULT_FONT.family` 改为 `unifont`；
7. 确保浏览器设置页/`src/ui` 字体变量也同步，不要只改桌宠窗口；
8. 旧字体文件可以保留作兼容，但不得再作为默认字体。

### 8.3 去除淡入淡出

`src/desktop/index.html` 当前仍有：

```css
transition: opacity 0.18s ease;
```

必须去掉 `video.pet-video` 的 `opacity` 过渡，改为直接切换。  
同时不要把气泡、菜单、tooltip 的过渡误删。

### 8.4 修复切换闪烁

`src/desktop/sprite.js` 当前仍是在 `loadeddata` 时立即：

```js
el.classList.add('is-front');
old.classList.remove('is-front');
old.pause();
```

必须改成：

1. 新视频先播放；
2. 等 `requestVideoFrameCallback` 确认首帧产出；
3. 新层先低于旧层，旧层继续显示；
4. 至少经过两次 `requestAnimationFrame`；
5. 再把新层抬到前台并撤掉旧层；
6. 用 `z-index` 显式控制层叠；
7. 在极少数不支持 `requestVideoFrameCallback` 的环境回退到双 rAF。

验收标准：连续快速切换动画时，不出现整只宠物消失的透明帧。

---

## 9. 测试命令与提交前检查

在 `D:/dsh-pet-standalone` 执行：

```bash
npm install
npm run build
npm run typecheck
npm test
npm run lint
npm run format:check
npm run check:openapi
npm run app:smoke
```

如果环境无法启动 Electron，至少保证：

- TypeScript 编译通过；
- 单元测试通过；
- `node --check` 检查桥接插件和桌面脚本；
- `check:openapi` 通过；
- 手工用 mock HTTP 验证桥接协议。

提交前必须检查：

```bash
git status --short
git diff --check
```

---

## 10. 禁止事项

- 不要把 DSH 桥接写成浏览器 client 或 `dsh.client` 插件。
- 不要依赖 `window`、DOM、React、`react-dom`。
- 不要新增 HTTP/WebSocket 监听端口。
- 不要把所有 session 状态合并成一个无 sessionId 的全局 POST。
- 不要用最后写入者覆盖多会话状态。
- 不要把工具错误永久当成全局 error。
- 不要把审批等待和普通空闲混为一谈。
- 不要直接修改 dsh-pet-ng 的构建产物 `lib/` 而忘记改 `src/`。
- 不要在没有测试的情况下重排旧 6 档索引。
- 不要通过压缩/压缩后文件很小就判断“已完成”；退出、崩溃、空闲都要区分。
- 不要在最终视觉改造前就删除旧素材；先完成协议和多会话测试。
- 不要提交任何包含真实 API Key、用户会话 id、memory.json 或私人路径的测试夹具。

---

## 11. 交付物

完成改造后至少应包含：

1. `src` 的多会话工作状态实现与测试；
2. `openapi.yaml` / `API.md` 的新协议文档；
3. `bridge/` 下的 dsh-tui 桥接插件包与安装说明；
4. 22 个像素鲸娘 WebM、配置、logo；
5. GNU Unifont 字体与预设；
6. 无淡入淡出、无首帧闪烁的桌面切帧实现；
7. 多会话和 DSH 事件的手工验收记录；
8. 更新的 `README.md` 或单独的迁移/安装说明。

---

## 12. 交接时必须说明的事实

后续智能体接手时，必须能回答：

- dsh-pet-ng 当前端口是什么，桥接插件如何发现端口？
- bridge 插件安装在哪个 dsh-tui profile，入口是什么？
- `sessionId` 和 `sessionName` 分别从哪里取？
- 多会话优先级和终态 TTL 是什么？
- `approval/asked`、工具错误、`compaction/*`、子代理分别对应哪个 state？
- 动画切换为什么不会闪？
- GNU Unifont 从哪个文件加载，MIME 是否正确？
- 哪些文件是用户数据，哪些是仓库内置默认，升级时如何不丢用户配置？
