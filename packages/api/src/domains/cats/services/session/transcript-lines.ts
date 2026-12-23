import { createReadStream } from 'node:fs';
import { normalizeTranscriptEvent } from './TranscriptEventEnvelope.js';
import type { TranscriptIndex } from './TranscriptReader.js';

/**
 * Own the file for exactly as long as the consumer needs it. A readline iterator
 * can detach on break while its input is still reading. A later seal deadline
 * would then emit an unhandled AbortError on the abandoned interface.
 */
export async function* transcriptLines(path: string, signal?: AbortSignal, start = 0): AsyncGenerator<string> {
  signal?.throwIfAborted();
  const input = createReadStream(path, { start, encoding: 'utf8', signal });
  let pending = '';
  try {
    // The Readable async iterator destroys its input on early return and owns
    // late stream errors. Node's UTF-8 decoder carries partial code points.
    for await (const chunk of input) {
      const parts: string[] = chunk.split(/\r\n|[\r\n]/u);
      parts[0] = pending + parts[0];
      pending = parts.pop() ?? '';
      for (const line of parts) {
        signal?.throwIfAborted();
        if (line.trim()) yield line;
      }
    }
    signal?.throwIfAborted();
    if (pending.trim()) yield pending;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

function sparseStart(index: TranscriptIndex | null, cursor: number) {
  if (index?.v !== 1 || !Number.isSafeInteger(index.stride) || index.stride <= 0 || !Array.isArray(index.offsets))
    return;
  const slot = Math.floor(cursor / index.stride);
  const offset = index.offsets[slot];
  if (slot > 0 && Number.isSafeInteger(offset) && offset > 0) return { offset, first: slot * index.stride };
}

export function parseTranscriptLine(line: string) {
  try {
    return normalizeTranscriptEvent(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** Verify the sparse byte offset against the first envelope, falling back to a scan for stale indexes. */
export async function* pageLines(path: string, index: TranscriptIndex | null, cursor: number, signal?: AbortSignal) {
  const start = sparseStart(index, cursor);
  if (start) {
    let lineNo = start.first;
    for await (const line of transcriptLines(path, signal, start.offset)) {
      if (lineNo === start.first && parseTranscriptLine(line)?.eventNo !== start.first) break;
      yield { line, lineNo: lineNo++ };
    }
    if (lineNo > start.first) return;
  }
  let lineNo = 0;
  for await (const line of transcriptLines(path, signal)) yield { line, lineNo: lineNo++ };
}
