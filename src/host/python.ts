/**
 * What the MicroPython editor needs from its host, on Calliope Campus as on
 * its own address.
 */
import type { CalliopeVersion } from '../helpers';

/**
 * The micro:bit board id the MicroPython editor builds a hex for, from the
 * Calliope mini the widget detected: the mini 1 and 2 are V1-class silicon
 * (DAL, nRF51) → 9900, the mini 3 is CODAL (nRF52) → 9903; null while unknown.
 * The numeric id, never the widget's 'V2': the editor reads 'v2' as a
 * micro:bit V2 (= mini 3), which would put an nRF52 hex on a mini 2.
 */
export function pythonBoardId(version: CalliopeVersion | undefined): '9900' | '9903' | null {
  if (version === 'V1' || version === 'V2') return '9900';
  if (version === 'V3') return '9903';
  return null;
}
