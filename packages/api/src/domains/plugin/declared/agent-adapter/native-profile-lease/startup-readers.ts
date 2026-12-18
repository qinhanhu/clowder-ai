import type Database from 'better-sqlite3';
import { type NativeProfileLeaseLayout, type ProfileTurnOwner, parseNativeTurnOwner } from './store.js';

export type LeaseRow = { token: string; owner: string };
export type Reader = { token: string; owner: ProfileTurnOwner };

// Keep the original slot occupied until the last reader leaves. The first reader
// remains the visible owner, and each peer retains its own crash-recovery evidence.
export function startupReaders(row: LeaseRow, home: string, layout: NativeProfileLeaseLayout): Reader[] | undefined {
  const { peers, ...owner } = parseNativeTurnOwner(row.owner, home, layout) as ProfileTurnOwner & {
    peers?: LeaseRow[];
  };
  if (peers === undefined) return undefined;
  return [
    { token: row.token, owner },
    ...peers.map((peer) => ({ token: peer.token, owner: parseNativeTurnOwner(peer.owner, home, layout) })),
  ];
}

export function writeStartupReaders(db: Database.Database, readers: Reader[]) {
  const [first, ...others] = readers;
  if (!first) {
    db.prepare('DELETE FROM native_profile_turn WHERE slot = 1').run();
    return;
  }
  const peers = others.map(({ token, owner }) => ({ token, owner: JSON.stringify(owner) }));
  db.prepare(
    'INSERT INTO native_profile_turn (slot, token, owner) VALUES (1, ?, ?) ON CONFLICT(slot) DO UPDATE SET token = excluded.token, owner = excluded.owner',
  ).run(first.token, JSON.stringify({ ...first.owner, peers }));
}

export function releaseStartupReader(
  db: Database.Database,
  home: string,
  layout: NativeProfileLeaseLayout,
  token: string,
) {
  db.transaction(() => {
    const row = db.prepare('SELECT token, owner FROM native_profile_turn WHERE slot = 1').get() as LeaseRow | undefined;
    const readers = row && startupReaders(row, home, layout);
    if (!readers?.some((reader) => reader.token === token)) return;
    writeStartupReaders(
      db,
      readers.filter((reader) => reader.token !== token),
    );
  }).immediate();
}
