import { promisify } from 'node:util';
import { crc32, deflateRaw } from 'node:zlib';
import { readAiDecisions, readGameRecords, type SeatRecord } from '../db/database';
import { dataGuide, analysisPrompt } from './coachExportText';

const compress = promisify(deflateRaw);

export function verifyCoachToken(token: unknown): { ok: true } | { ok: false; error: string } {
  const expected = process.env.COACH_TOKEN;
  if (!expected) return { ok: false, error: 'AI 教练未启用（服务器未配置 COACH_TOKEN）' };
  if (typeof token !== 'string' || !token) return { ok: false, error: '请输入访问口令' };
  if (token !== expected) return { ok: false, error: '访问口令错误' };
  return { ok: true };
}

function roundKey(roomId: unknown, round: unknown): string | undefined {
  if (typeof roomId !== 'string' || !roomId || typeof round !== 'number' || !Number.isInteger(round)) return;
  return JSON.stringify([roomId, round]);
}

function exportRound(record: any) {
  const playerSeats = new Map<unknown, number>();
  const seats: Array<Partial<SeatRecord> | null> = Array.isArray(record.seats) ? record.seats : [];
  for (let seat = 0; seat < 4; seat++) {
    const id = record[`player${seat + 1}_id`];
    if (typeof id === 'string') playerSeats.set(id, seat);
  }
  for (const seat of seats) {
    if (typeof seat?.id === 'string' && typeof seat.seatIndex === 'number') {
      playerSeats.set(seat.id, seat.seatIndex);
    }
  }
  let rankings: any[] = [];
  try {
    const parsed = JSON.parse(record.ranking_json);
    if (Array.isArray(parsed)) rankings = parsed;
  } catch { /* Some legacy records have no rankings. */ }

  return {
    room_id: record.room_id ?? record.roomId ?? null,
    round_number: record.round_number ?? null,
    winner_team: record.winner_team ?? null,
    final_level: record.final_level ?? null,
    ai_difficulty: record.ai_difficulty ?? null,
    composition: record.composition ?? null,
    seats: seats.filter(seat => seat != null).map(seat => ({ seat: seat.seatIndex, ai: seat.isAI, level: seat.level })),
    rankings: rankings.filter(Boolean).map(rank => ({
      seat: playerSeats.get(rank.playerId) ?? null,
      rank: rank.rank,
    })),
    started_at: record.started_at ?? null,
    ended_at: record.ended_at ?? null,
    duration_ms: record.duration_ms ?? null,
    created_at: record.created_at ?? null,
  };
}

function exportDecision(decision: any) {
  const fields = [
    'roomId', 'round', 'actionIndex', 'ts', 'seat', 'difficulty', 'decisionPath', 'model', 'modelProposal',
    'action', 'legalOptions', 'initialPick', 'afterGuards', 'afterTwoTricks', 'finalPick', 'adjustedFromInitial', 'appliedRules',
    'handSize', 'handRanks', 'handWilds', 'free', 'lastPattern', 'level', 'oppMin', 'leadCount', 'nextCount',
    'partnerCount', 'elapsedMs', 'opponentTactics', 'teammateTactics', 'review',
  ];
  return JSON.stringify(Object.fromEntries(fields.map(field => [field, decision[field] ?? null])));
}

/** Write a ZIP with fixed ASCII filenames and DEFLATE-compressed UTF-8 entries. */
async function zipFiles(files: Record<string, string>): Promise<Buffer> {
  const contents: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [filename, text] of Object.entries(files)) {
    const name = Buffer.from(filename);
    const data = Buffer.from(text);
    const packed = await compress(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0x21, 12); // Fixed DOS date: 1980-01-01.
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    contents.push(local, name, packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    local.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    offset += local.length + name.length + packed.length;
  }

  const count = directory.length / 2;
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...contents, centralDirectory, end]);
}

export type CoachExportResult =
  | { ok: true; archive: Buffer; filename: string; games: number; decisions: number }
  | { ok: false; error: string };

function configuredGameLimit(): number | undefined {
  const limit = Number(process.env.COACH_MAX_GAMES);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

export type CoachExportRange = { ok: true; maxGames: number } | { ok: false; error: string };

export async function getCoachExportRange(token: unknown): Promise<CoachExportRange> {
  const auth = verifyCoachToken(token);
  if (!auth.ok) return auth;
  return { ok: true, maxGames: (await readGameRecords(configuredGameLimit())).length };
}

export async function createCoachExport(input: { token?: unknown; games?: unknown }): Promise<CoachExportResult> {
  const auth = verifyCoachToken(input.token);
  if (!auth.ok) return auth;
  const requested = typeof input.games === 'number' && Number.isSafeInteger(input.games) ? input.games : 10;
  if (requested <= 0) return { ok: false, error: '请至少选择 1 副牌' };
  const records = (await readGameRecords(Math.min(requested, configuredGameLimit() ?? requested))).map(exportRound);
  if (!records.length) return { ok: false, error: '暂无已结算的牌局可下载' };

  const selected = new Set(records.map(record => roundKey(record.room_id, record.round_number)));
  selected.delete(undefined);
  const decisions: string[] = [];
  if (selected.size) {
    for await (const decision of readAiDecisions()) {
      if (selected.has(roundKey(decision.roomId, decision.round))) decisions.push(exportDecision(decision));
    }
  }

  const exportedAt = new Date().toISOString();
  const archive = await zipFiles({
    'rounds.json': JSON.stringify({ schema_version: 1, exported_at: exportedAt, rounds: records }, null, 2) + '\n',
    'ai-decisions.jsonl': decisions.length ? decisions.join('\n') + '\n' : '',
    'README.md': dataGuide(records.length, decisions.length),
    'analysis-prompt.md': analysisPrompt,
  });
  return {
    ok: true, archive, filename: `ai-coach-data-${exportedAt.slice(0, 19).replace(/[:T]/g, '-')}.zip`,
    games: records.length, decisions: decisions.length,
  };
}
