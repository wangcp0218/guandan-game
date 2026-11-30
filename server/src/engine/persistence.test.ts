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
      roundNumber: 3,
      aiDifficulty: 'high',
      composition: 'human-ai',
      seats: [{ id: 'a', isAI: false, seatIndex: 0 }],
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
    assert.equal(records[0].round_number, 3);
    assert.equal(records[0].ai_difficulty, 'high');
    assert.equal(records[0].composition, 'human-ai');

    db.appendAiDecisions([
      { seat: 0, action: 'single:5:1', difficulty: 'high' },
      { seat: 2, action: 'PASS', difficulty: 'high' },
    ]);
    const decisionsPath = path.join(dir, 'data', 'ai-decisions.jsonl');
    const lines = fs.readFileSync(decisionsPath, 'utf-8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).seat, 0);
    assert.equal(JSON.parse(lines[1]).action, 'PASS');

    // Rotation: with a tiny cap the existing file rotates to `.1` on next append.
    process.env.OOWSP_DECISIONS_MAX_BYTES = '10';
    try {
      db.appendAiDecisions([{ seat: 1, action: 'pair:7:2' }]);
      assert.equal(fs.existsSync(decisionsPath + '.1'), true);
      const afterRotate = fs.readFileSync(decisionsPath, 'utf-8').trim().split('\n');
      assert.equal(afterRotate.length, 1);
      assert.equal(JSON.parse(afterRotate[0]).action, 'pair:7:2');
    } finally {
      delete process.env.OOWSP_DECISIONS_MAX_BYTES;
    }
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
