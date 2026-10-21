# dsh-pet-ng-bridge

dsh-tui 的宿主侧桥接插件：监听 DSH 会话事件，把每个会话的工作状态通过本机 HTTP
推送到 dsh-pet-ng 桌宠。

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
`connection` / `llm` / `credentials` 等服务。

## 安装（dsh-tui profile）

把本目录作为本地包加入 profile 依赖，并让 profile 的 bundle 列表包含它：

```jsonc
{
  "dependencies": {
    "dsh-pet-ng-bridge": "file:<仓库路径>/bridge",
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-harness-tui/dsh-tui", "dsh-pet-ng-bridge"],
    },
  },
}
```

然后在 profile 中安装依赖并重启 dsh-tui。也可以使用创造模式的 `plugin_manager`
把本目录作为本地 bundle 安装；本包已带 `dsh.bundle.patch` 与 `cordis.patch.yml`，
入口是包根目录的 `index.js`，不要直接指向裸 `.mjs` 文件。

## 配置

- 默认连接 `http://127.0.0.1:7340`。
- dsh-pet-ng 端口被占用时会向后顺延；插件会探测 `7340..7364` 的 `/health`。
- 可用 `DSH_PET_NG_URL` 覆盖服务地址，只接受回环地址（`127.0.0.1` /
  `localhost` / `::1`）。显式配置时不再扫描端口。

## 状态协议

每次发送一个会话自己的状态，不做全局覆盖：

```json
{
  "sessionId": "唯一会话 id",
  "sessionName": "会话显示名",
  "state": "working",
  "text": "可选文案",
  "ttlSec": 75
}
```

`state` 可为 `thinking` / `working` / `result` / `waiting` / `success` /
`error` / `compacting` / `subagent`，或 `null`（清空该会话）。会话名优先取
`session/title` / session header，取不到时用 session id 前 8 位。

## 测试

```sh
cd bridge
npm test
npm run check
```

测试不需要 dsh-pet-ng 真的启动：单元测试用内存 transport，集成测试启动一个本机 mock
HTTP 服务验证请求路径与 JSON 载荷。
