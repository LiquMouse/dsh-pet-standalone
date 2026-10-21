/**
 * 鲸娘形象配置守卫：
 *   - 所有被 animations 引用的 WebM 都存在；
 *   - 待机池只保留「鲸娘-待机眨眼」，随机待机分类不混入任务/工作状态动作；
 *   - 用户指定的工作状态、鼠标、拖拽、睡眠/吵醒映射都已落到配置。
 *
 * 跑法：node --experimental-strip-types --test src/desktop/whale-assets.test.ts
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { readAllConfig } from '../core/config.ts';
import { flattenConfigPets } from '../shared/config.ts';
import type { Animations, EventSlot } from '../shared/types.ts';

const WEBM_DIR = fileURLToPath(new URL('../../assets/webm/', import.meta.url));

function flattenSlots(pool: readonly EventSlot[] | undefined): string[] {
  if (!pool) return [];
  return pool.flatMap((slot) => (Array.isArray(slot) ? slot : [slot]));
}

function allReferencedAnimations(animations: Animations): string[] {
  const refs = new Set<string>();
  for (const name of animations.idle) refs.add(name);
  for (const name of animations.turn) refs.add(name);
  for (const name of animations.drag) refs.add(name);
  for (const name of animations.clicks) refs.add(name);
  for (const action of animations.moves.actions) refs.add(action.name);
  for (const category of animations.categories) {
    for (const name of category.actions) refs.add(name);
  }
  for (const pool of Object.values(animations.events)) {
    for (const name of flattenSlots(pool)) refs.add(name);
  }
  return [...refs].sort();
}

function defaultAnimations(): Animations {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-ng-whale-'));
  try {
    const merged = readAllConfig({
      defaultFile: fileURLToPath(new URL('../../assets/config.jsonc', import.meta.url)),
      userFile: join(dir, 'main-config.jsonc'),
      petDir: join(dir, 'pet'),
    });
    const pets = flattenConfigPets(merged);
    assert.ok(pets.length > 0);
    return pets[0].animations as Animations;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('鲸娘形象与动作映射', () => {
  test('所有配置引用的鲸娘 WebM 都存在', () => {
    const animations = defaultAnimations();
    const refs = allReferencedAnimations(animations);
    for (const name of refs) {
      assert.equal(existsSync(join(WEBM_DIR, `${name}.webm`)), true, `缺少素材：${name}.webm`);
    }
    assert.ok(
      refs.every((name) => name.startsWith('鲸娘-')),
      '内置配置不应再引用旧形象动作',
    );
  });

  test('待机池只有一个动作，随机待机分类不混入任务动作', () => {
    const animations = defaultAnimations();
    assert.deepEqual(animations.idle, ['鲸娘-待机眨眼']);

    const workActions = new Set(flattenSlots(animations.events.workStatus));
    const taskOnly = new Set([
      ...workActions,
      '鲸娘-被吵醒',
      '鲸娘-被拎起来',
      '鲸娘-被挠痒痒',
      '鲸娘-戳左边',
      '鲸娘-戳右边',
    ]);
    for (const category of animations.categories) {
      for (const name of category.actions) {
        assert.equal(taskOnly.has(name), false, `随机待机分类「${category.id}」混入任务动作：${name}`);
      }
    }
  });

  test('用户指定的工作状态、鼠标与拖拽映射', () => {
    const animations = defaultAnimations();
    const work = animations.events.workStatus;
    assert.equal(flattenSlots([work[0]]).includes('鲸娘-思考中'), true);
    assert.equal(flattenSlots([work[1]]).includes('鲸娘-敲代码'), true);
    assert.equal(flattenSlots([work[3]]).includes('鲸娘-需要你确认'), true);
    assert.equal(flattenSlots([work[4]]).includes('鲸娘-任务完成'), true);
    assert.equal(flattenSlots([work[6]]).includes('鲸娘-上下文清理'), true);
    assert.equal(flattenSlots([work[7]]).includes('鲸娘-小鲸鱼分身'), true);

    assert.deepEqual(animations.clicks, ['鲸娘-被挠痒痒', '鲸娘-戳右边', '鲸娘-戳左边']);
    assert.deepEqual(animations.drag, ['鲸娘-被拎起来']);
  });

  test('睡眠、吵醒与游动都有独立事件/移动槽位', () => {
    const animations = defaultAnimations();
    assert.deepEqual(animations.events.sleep, ['鲸娘-呼呼大睡']);
    assert.deepEqual(animations.events.wake, ['鲸娘-被吵醒']);
    assert.equal(
      animations.moves.actions.some((action) => action.name === '鲸娘-游来游去'),
      true,
    );
  });
});
