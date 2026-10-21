/**
 * 动画切换双缓冲守卫：
 *   - 视频层不得再使用 opacity 过渡；
 *   - 新层先以 is-live（低 z-index）在旧层后播放；
 *   - 必须等 requestVideoFrameCallback 首帧 + 两个 rAF 后才抬到 is-front；
 *   - 不支持 rVFC 时回退双 rAF。
 *
 * 跑法：node --experimental-strip-types --test src/desktop/animation-switch.test.ts
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const html = readFileSync(fileURLToPath(new URL('./index.html', import.meta.url)), 'utf8');
const sprite = readFileSync(fileURLToPath(new URL('./sprite.js', import.meta.url)), 'utf8');

function petVideoCss(): string {
  const start = html.indexOf('video.pet-video {');
  assert.notEqual(start, -1, 'index.html 应包含 video.pet-video 样式');
  const end = html.indexOf('video.pet-video.is-front', start);
  assert.notEqual(end, -1, 'index.html 应包含 video.pet-video.is-front 样式');
  return html.slice(start, html.indexOf('}', end) + 1);
}

describe('视频双缓冲切换', () => {
  test('pet-video 不使用 opacity / 淡入淡出过渡', () => {
    const css = petVideoCss();
    assert.equal(/transition\s*:/.test(css), false, 'pet-video 不得有 transition');
    assert.equal(/opacity\s*:/.test(css), false, 'pet-video 不得依赖 opacity 切层');
  });

  test('新旧层用显式 z-index 与 is-live/is-front 控制', () => {
    const css = petVideoCss();
    assert.match(css, /z-index\s*:\s*1/);
    assert.match(html, /video\.pet-video\.is-live\s*\{[^}]*visibility:\s*visible/s);
    assert.match(html, /video\.pet-video\.is-front\s*\{[^}]*z-index:\s*2/s);
    assert.match(sprite, /classList\.add\('is-live'\)/);
    assert.match(sprite, /classList\.add\('is-front'\)/);
    assert.match(sprite, /classList\.remove\('is-live'\)/);
  });

  test('首帧确认 + 双 rAF 后才 promote，旧层期间继续显示', () => {
    assert.match(sprite, /requestVideoFrameCallback/);
    assert.match(sprite, /afterTwoRafs/);
    assert.match(sprite, /requestAnimationFrame\(\(\) => \{[\s\S]*requestAnimationFrame\(callback\)/);
    assert.match(sprite, /const promote = \(\) =>[\s\S]*classList\.add\('is-front'\)/);
    assert.match(sprite, /old\.classList\.remove\('is-live'\)[\s\S]*old\.pause\(\)/);
  });
});
