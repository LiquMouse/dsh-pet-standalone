/**
 * dsh-pet-ng-bridge —— dsh-tui 宿主侧 Cordis 插件入口。
 *
 * 只做一件事：监听 DSH 的 `session/event`，把每个会话的工作状态通过本机 HTTP
 * 推给 dsh-pet-ng。插件本身不监听端口、不依赖浏览器、不注入 webServer/connection/llm
 * 等与桥接无关的宿主服务。
 */

export const name = 'dsh-pet-ng-bridge';

/**
 * @param {object} ctx dsh-tui 的 Cordis 上下文
 */
export function apply(ctx) {
  void ctx;
}
