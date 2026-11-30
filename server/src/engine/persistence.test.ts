import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The database module resolves its file paths from process.cwd() at import
// time, so run this test inside an isolated temporary working directory and
// import the module dynamically afterwards.
test('saveGameRecord and updateUserLevel persist to JSON files', async () => {
  const originalCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oowsp-db-'));
  process.chdir(dir);
  try {
    const db = await import('../db/database');

    const userId = db.createUser('alice', 'hash');
    assert.equal(db.findUserByUsername('alice')?.username, 'alice');

    db.updateUserLevel(userId, 5);
    assert.equal(db.findUserById(userId)?.level, 5);

    db.saveGameRecord({
      id: 'rec-1',
      roomId: 'room-1',
      playerIds: ['a', 'b', 'c', 'd'],
      winnerTeam: 0,
      finalLevel: 6,
      rankingJson: JSON.stringify([{ playerId: 'a', rank: 1 }]),
    });

    const recordsPath = path.join(dir, 'data', 'records.json');
    const records = JSON.parse(fs.readFileSync(recordsPath, 'utf-8'));
    assert.equal(records.length, 1);
    assert.equal(records[0].id, 'rec-1');
    assert.equal(records[0].room_id, 'room-1');
    assert.equal(records[0].winner_team, 0);
    assert.equal(records[0].final_level, 6);
    assert.equal(records[0].player1_id, 'a');
    assert.equal(records[0].player4_id, 'd');
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
