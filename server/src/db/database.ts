import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';

const DB_DIR = path.join(process.cwd(), 'data');
const USERS_FILE = path.join(DB_DIR, 'users.json');
const RECORDS_FILE = path.join(DB_DIR, 'records.json');
const DECISIONS_FILE = path.join(DB_DIR, 'ai-decisions.jsonl');

function ensureDb() {
  if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
  if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '[]');
  if (!fs.existsSync(RECORDS_FILE)) fs.writeFileSync(RECORDS_FILE, '[]');
}

function readJson(file: string): any[] {
  ensureDb();
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return [];
  }
}

function writeJson(file: string, data: any[]) {
  ensureDb();
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
}

export function createUser(username: string, passwordHash: string): string {
  const users = readJson(USERS_FILE);
  const id = uuidv4();
  users.push({ id, username, password_hash: passwordHash, level: 2, created_at: new Date().toISOString() });
  writeJson(USERS_FILE, users);
  return id;
}

export function findUserByUsername(username: string) {
  const users = readJson(USERS_FILE);
  return users.find((u: any) => u.username === username) || null;
}

export function findUserById(id: string) {
  const users = readJson(USERS_FILE);
  return users.find((u: any) => u.id === id) || null;
}

export function updateUserLevel(id: string, level: number) {
  const users = readJson(USERS_FILE);
  const idx = users.findIndex((u: any) => u.id === id);
  if (idx >= 0) {
    users[idx].level = level;
    writeJson(USERS_FILE, users);
  }
}

export interface SeatRecord {
  id: string;
  name?: string;
  isAI: boolean;
  seatIndex: number;
  level?: number;
}

export interface GameRecordInput {
  id: string;
  roomId: string;
  playerIds: string[];
  winnerTeam: number;
  finalLevel: number;
  rankingJson: string;
  roundNumber?: number;
  aiDifficulty?: string;
  aiProvider?: string;
  aiModel?: string;
  composition?: string;
  seats?: SeatRecord[];
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
}

export function saveGameRecord(record: GameRecordInput) {
  const records = readJson(RECORDS_FILE);
  const ids = record.playerIds;
  records.push({
    id: record.id,
    room_id: record.roomId,
    player1_id: ids[0] ?? null,
    player2_id: ids[1] ?? null,
    player3_id: ids[2] ?? null,
    player4_id: ids[3] ?? null,
    winner_team: record.winnerTeam,
    final_level: record.finalLevel,
    ranking_json: record.rankingJson,
    round_number: record.roundNumber ?? null,
    ai_difficulty: record.aiDifficulty ?? null,
    ai_provider: record.aiProvider ?? null,
    ai_model: record.aiModel ?? null,
    composition: record.composition ?? null,
    seats: record.seats ?? null,
    started_at: record.startedAt ?? null,
    ended_at: record.endedAt ?? null,
    duration_ms: record.durationMs ?? null,
    created_at: new Date().toISOString(),
  });
  writeJson(RECORDS_FILE, records);
}

/** Append AI decision detail lines (JSONL). Append-only so a long game never
 * rewrites the whole file; one line per AI decision, no other players' hands.
 * Rotates the file to `<file>.1` once it exceeds the size cap (default 20 MB,
 * override with OOWSP_DECISIONS_MAX_BYTES) so it never grows without bound. */
export function appendAiDecisions(records: Record<string, unknown>[]) {
  if (!records.length) return;
  ensureDb();
  const maxBytes = Number(process.env.OOWSP_DECISIONS_MAX_BYTES) || 20 * 1024 * 1024;
  try {
    if (fs.existsSync(DECISIONS_FILE) && fs.statSync(DECISIONS_FILE).size > maxBytes) {
      fs.renameSync(DECISIONS_FILE, DECISIONS_FILE + '.1');
    }
  } catch {
    // Rotation is best-effort; never block appending.
  }
  const text = records.map(record => JSON.stringify(record)).join('\n') + '\n';
  fs.appendFileSync(DECISIONS_FILE, text, 'utf-8');
}

/** Most recent per-round game records (newest last), capped to `limit`. */
export function readGameRecords(limit = 100): any[] {
  const records = readJson(RECORDS_FILE);
  return limit > 0 ? records.slice(-limit) : records;
}

/** Most recent AI decision detail lines (newest last), capped to `limit`. */
export function readAiDecisions(limit = 300): any[] {
  ensureDb();
  try {
    if (!fs.existsSync(DECISIONS_FILE)) return [];
    const lines = fs.readFileSync(DECISIONS_FILE, 'utf-8').split('\n').filter(Boolean);
    const parsed: any[] = [];
    for (const line of lines) {
      try { parsed.push(JSON.parse(line)); } catch { /* skip malformed line */ }
    }
    return limit > 0 ? parsed.slice(-limit) : parsed;
  } catch {
    return [];
  }
}
