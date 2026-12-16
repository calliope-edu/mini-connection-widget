/**
 * The name pattern the user drew to find their Calliope over Bluetooth.
 *
 * Kept here and not in the connection panel: the panel is unmounted with every
 * click on "Verbinden" / "Trennen" (its menu closes), which used to take the
 * drawing along. It is also kept in localStorage, so it survives a reload. It
 * stays until something else is drawn or a mini on USB brings its own name.
 */

import { writable, type Readable } from './store';
import { friendlyNameToPattern } from './friendly-name';

const STORAGE_KEY = 'calliope-name-pattern';

export function emptyPattern(): boolean[][] {
  return Array.from({ length: 5 }, () => Array<boolean>(5).fill(false));
}

/** 25 characters, row by row from the top: `1` lit, `0` dark. */
function serialize(grid: boolean[][]): string {
  return grid.map((row) => row.map((on) => (on ? '1' : '0')).join('')).join('');
}

function load(): boolean[][] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (raw && /^[01]{25}$/.test(raw)) {
      return emptyPattern().map((row, r) => row.map((_, c) => raw[r * 5 + c] === '1'));
    }
  } catch { /* localStorage may throw in sandboxed iframes */ }
  return emptyPattern();
}

const _namePattern = writable<boolean[][]>(load());
export const namePattern: Readable<boolean[][]> = { subscribe: _namePattern.subscribe };

export function setNamePattern(grid: boolean[][]): void {
  _namePattern.set(grid);
  try { localStorage.setItem(STORAGE_KEY, serialize(grid)); } catch { /* see load() */ }
}

let lastPrefill: string | undefined;

/**
 * Take over the name of the mini on USB, so that a following Bluetooth connect
 * looks for the same one. Once per name: what the user draws afterwards stays.
 */
export function prefillNamePattern(friendlyName: string): void {
  if (friendlyName === lastPrefill) return;
  const grid = friendlyNameToPattern(friendlyName);
  if (!grid) return;
  lastPrefill = friendlyName;
  setNamePattern(grid);
}
