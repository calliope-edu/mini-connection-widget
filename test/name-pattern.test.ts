import { test } from 'node:test';
import assert from 'node:assert/strict';

const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
  },
});

const { get } = await import('../src/store.ts');
const { friendlyNameToPattern, patternToFriendlyName } = await import('../src/friendly-name.ts');

/** The module as a freshly loaded page gets it. */
let loads = 0;
const load = () =>
  import(`../src/name-pattern.ts?load=${++loads}`) as Promise<typeof import('../src/name-pattern.ts')>;

test('the drawn pattern is still there after a reload, half-drawn ones too', async () => {
  const before = await load();
  assert.equal(patternToFriendlyName(get(before.namePattern)), null);
  before.setNamePattern(friendlyNameToPattern('vazeg')!);
  assert.equal(patternToFriendlyName(get((await load()).namePattern)), 'vazeg');

  const half = before.emptyPattern();
  half[4][0] = true;
  before.setNamePattern(half);
  assert.deepEqual(get((await load()).namePattern), half);
});

test('a mini on USB brings its name once, later drawings stay', async () => {
  const m = await load();
  m.prefillNamePattern('vazeg');
  assert.equal(patternToFriendlyName(get(m.namePattern)), 'vazeg');
  m.setNamePattern(friendlyNameToPattern('tugop')!);
  m.prefillNamePattern('vazeg');
  assert.equal(patternToFriendlyName(get(m.namePattern)), 'tugop');
});

test('an unreadable stored value starts with an empty pad', async () => {
  stored.set('calliope-name-pattern', 'nonsense');
  const m = await load();
  assert.deepEqual(get(m.namePattern), m.emptyPattern());
});
