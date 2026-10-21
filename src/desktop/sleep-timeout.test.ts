/**
 * 超时睡觉设置守卫：
 *   - 内置默认值为 30 秒，并会被 flattenConfigPets 吹进每只宠物；
 *   - 桌面精灵使用配置值（0 = 不自动睡），不再硬编码共享常量；
 *   - 图形化设置界面有「超时睡觉」数字输入并通过保存请求提交。
 *
 * 跑法：node --experimental-strip-types --test src/desktop/sleep-timeout.test.ts
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { readAllConfig } from '../core/config.ts';
import { flattenConfigPets } from '../shared/config.ts';

const sprite = readFileSync(fileURLToPath(new URL('./sprite.js', import.meta.url)), 'utf8');
const panel = readFileSync(fileURLToPath(new URL('../ui/pet-panel.tsx', import.meta.url)), 'utf8');

function defaultPets() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-ng-sleep-'));
  try {
    const merged = readAllConfig({
      defaultFile: fileURLToPath(new URL('../../assets/config.jsonc', import.meta.url)),
      userFile: join(dir, 'main-config.jsonc'),
      petDir: join(dir, 'pet'),
    });
    return flattenConfigPets(merged);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('超时睡觉时间', () => {
  test('内置默认 30 秒，并吹进每只宠物实例', () => {
    const pets = defaultPets();
    assert.ok(pets.length > 0);
    for (const pet of pets) assert.equal(pet.sleepAfterSec, 30);
  });

  test('桌面精灵读取 sleepAfterSec，0 时禁用睡眠定时器', () => {
    assert.match(sprite, /const sleepAfterSec = Number\(pet\.sleepAfterSec/);
    assert.match(sprite, /this\.sleepAfterMs = Number\.isFinite\(sleepAfterSec\)/);
    assert.match(sprite, /this\.sleepAfterMs <= 0/);
    assert.match(sprite, /\}, this\.sleepAfterMs\)/);
  });

  test('图形化设置界面提供超时睡觉输入并提交它', () => {
    assert.match(panel, /超时睡觉/);
    assert.match(panel, /sleepAfterSec: globals\.sleepAfterSec/);
    assert.match(panel, /onChange=\{\(event\) => setGlobals\(\{ \.\.\.globals, sleepAfterSec: Number/);
  });
});
