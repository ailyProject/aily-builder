import native from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

// A busy reader can reopen the file between timer ticks. Try a short burst
// of asynchronous renames to catch the gap, then back off for longer locks.
// Only retry the replacement, never remove the existing destination.
const sharingErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);
const roundDelays = [0, 5, 10, 20, 40, 80];
const attemptsPerRound = 12;

async function replace(temporary: string, destination: string): Promise<void> {
  if (process.platform !== 'win32') return native.rename(temporary, destination);
  let lastError: unknown;
  for (const delay of roundDelays) {
    if (delay) await setTimeout(delay);
    for (let attempt = 0; attempt < attemptsPerRound; attempt++) {
      try { await native.rename(temporary, destination); return; }
      catch (error) {
        if (!sharingErrors.has((error as NodeJS.ErrnoException).code || '')) throw error;
        lastError = error;
      }
    }
  }
  throw lastError;
}

/** Readers see an old or new complete JSON record. The last replacement wins. */
export async function publishAtomicJsonCache(destination: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new TypeError('Cache value is not JSON serializable');
  await native.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  let handle: native.FileHandle | undefined, ownsTemporary = false;
  try {
    handle = await native.open(temporary, 'wx');
    ownsTemporary = true;
    await handle.writeFile(serialized + '\n', 'utf8');
    await handle.close();
    handle = undefined;
    await replace(temporary, destination);
  } catch (error) {
    // A failed open did not grant ownership. Cleanup cannot replace the
    // publication error or touch another writer's temporary/destination.
    if (handle) { try { await handle.close(); } catch { /* Preserve publication failure. */ } }
    if (ownsTemporary) { try { await native.unlink(temporary); } catch { /* Preserve publication failure. */ } }
    throw error;
  }
}
