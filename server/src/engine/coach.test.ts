import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';

function unzip(archive: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  const end = archive.length - 22;
  assert.equal(archive.readUInt32LE(end), 0x06054b50);
  const count = archive.readUInt16LE(end + 10);
  let central = archive.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    assert.equal(archive.readUInt32LE(central), 0x02014b50);
    const nameLength = archive.readUInt16LE(central + 28);
    const name = archive.toString('utf-8', central + 46, central + 46 + nameLength);
    const local = archive.readUInt32LE(central + 42);
    assert.equal(archive.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + archive.readUInt16LE(local + 26);
    const file = inflateRawSync(archive.subarray(start, start + archive.readUInt32LE(central + 20)));
    assert.equal(crc32(file), archive.readUInt32LE(central + 16));
    files.set(name, file.toString('utf-8'));
    central += 46 + nameLength;
  }
  return files;
}

test('coach export requires its passphrase and exports exactly the selected rounds and retained decisions', async () => {
  const cwd = process.cwd();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oowsp-coach-'));
  const previous = {
    token: process.env.COACH_TOKEN,
    maxGames: process.env.COACH_MAX_GAMES,
    maxBytes: process.env.OOWSP_DECISIONS_MAX_BYTES,
  };
  process.chdir(directory);
  try {
    const { createCoachExport, getCoachExportRange } = await import('./aiCoach');
    const { appendAiDecisions, saveGameRecord } = await import('../db/database');
    delete process.env.COACH_TOKEN;
    assert.equal((await createCoachExport({ token: 'test-token' })).ok, false);
    process.env.COACH_TOKEN = 'test-token';
    process.env.COACH_MAX_GAMES = '2';
    process.env.OOWSP_DECISIONS_MAX_BYTES = '1';
    assert.equal((await createCoachExport({ token: 'incorrect' })).ok, false);
    assert.equal((await getCoachExportRange('incorrect')).ok, false);
    assert.deepEqual(await getCoachExportRange('test-token'), { ok: true, maxGames: 0 });
    assert.deepEqual(await createCoachExport({ token: 'test-token', games: 0 }),
      { ok: false, error: '请至少选择 1 副牌' });
    assert.deepEqual(await createCoachExport({ token: 'test-token' }), { ok: false, error: '暂无已结算的牌局可下载' });

    const record = {
      id: 'id', roomId: 'room', playerIds: ['private-player-id'], winnerTeam: 0, finalLevel: 2,
      rankingJson: JSON.stringify([{ playerId: 'private-player-id', rank: 1 }]),
      seats: [{ id: 'private-player-id', name: 'private-name', isAI: false, seatIndex: 0 }],
    };
    saveGameRecord({ ...record, roundNumber: 1 });
    saveGameRecord({ ...record, roundNumber: 2 });
    saveGameRecord({ ...record, roomId: 'human-room', roundNumber: 1 });
    assert.deepEqual(await getCoachExportRange('test-token'), { ok: true, maxGames: 2 });

    appendAiDecisions([
      { roomId: 'room', round: 1, actionIndex: 0, action: 'PASS' },
      { roomId: 'room', round: 2, actionIndex: 1, action: 'single:5:1', handRanks: '5:1',
        legalOptions: ['single:5:1', 'PASS'], username: 'private-name', opponentTactics: 'ABC',
        review: { tactic: 'B', before: 'PASS', nextLeads: [1], ranks: [2, 1, 3, 4] } },
    ]);
    appendAiDecisions([
      { roomId: 'room', round: 2, actionIndex: 4, action: 'PASS', teammateTactics: ['T1', 'T3'] },
      { roomId: 'unmatched-room', round: 2, actionIndex: 1, action: 'PASS' },
    ]);

    const result = await createCoachExport({ token: 'test-token', games: 100 });
    assert.ok(result.ok);
    assert.match(result.filename, /^ai-coach-data-.*\.zip$/);
    assert.equal(result.games, 2);
    assert.equal(result.decisions, 2);
    const files = unzip(result.archive);
    assert.deepEqual([...files.keys()], ['rounds.json', 'ai-decisions.jsonl', 'README.md', 'analysis-prompt.md']);
    const data = JSON.parse(files.get('rounds.json')!);
    assert.deepEqual(data.rounds.map((round: any) => [round.room_id, round.round_number]), [['room', 2], ['human-room', 1]]);
    assert.deepEqual(data.rounds[0].rankings, [{ seat: 0, rank: 1 }]);
    const decisions = files.get('ai-decisions.jsonl')!.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(decisions.map(decision => decision.actionIndex), [1, 4]);
    assert.equal(decisions[0].handRanks, '5:1');
    assert.equal(decisions[0].opponentTactics, 'ABC');
    assert.deepEqual(decisions[0].review, { tactic: 'B', before: 'PASS', nextLeads: [1], ranks: [2, 1, 3, 4] });
    assert.equal(decisions[1].review, null);
    assert.deepEqual(decisions[1].teammateTactics, ['T1', 'T3']);
    assert.deepEqual(decisions[0].legalOptions, ['single:5:1', 'PASS']);
    assert.equal(decisions[1].legalOptions, null);
    assert.doesNotMatch([...files.values()].join('\n'), /private-player-id|private-name|test-token/);
    assert.match(files.get('README.md')!, /room_id \+ round_number/);
    assert.match(files.get('analysis-prompt.md')!, /固定种子/);
    assert.match(files.get('analysis-prompt.md')!, /分子、分母和统计单位/);
    assert.match(files.get('analysis-prompt.md')!, /无法判断它是否非法、被裁剪或参与评分/);

    const humanOnly = await createCoachExport({ token: 'test-token', games: 1 });
    assert.ok(humanOnly.ok);
    assert.equal(humanOnly.decisions, 0);
    assert.equal(unzip(humanOnly.archive).get('ai-decisions.jsonl'), '');

    delete process.env.COACH_MAX_GAMES;
    for (let roundNumber = 3; roundNumber <= 100; roundNumber++) saveGameRecord({ ...record, roundNumber });
    assert.deepEqual(await getCoachExportRange('test-token'), { ok: true, maxGames: 101 });
    const allRounds = await createCoachExport({ token: 'test-token', games: 101 });
    assert.ok(allRounds.ok);
    assert.equal(allRounds.games, 101);
  } finally {
    if (previous.token === undefined) delete process.env.COACH_TOKEN;
    else process.env.COACH_TOKEN = previous.token;
    if (previous.maxGames === undefined) delete process.env.COACH_MAX_GAMES;
    else process.env.COACH_MAX_GAMES = previous.maxGames;
    if (previous.maxBytes === undefined) delete process.env.OOWSP_DECISIONS_MAX_BYTES;
    else process.env.OOWSP_DECISIONS_MAX_BYTES = previous.maxBytes;
    process.chdir(cwd);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
