import fs from 'fs';
import path from 'path';
import { createInterface } from 'node:readline';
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

/** Per-round game records (newest last), optionally capped to `limit`. */
export async function readGameRecords(limit?: number): Promise<any[]> {
  try {
    const records = JSON.parse(await fs.promises.readFile(RECORDS_FILE, 'utf-8'));
    if (!Array.isArray(records)) return [];
    const rounds = records.filter(record => record && typeof record === 'object' && !Array.isArray(record));
    return limit === undefined ? rounds : rounds.slice(-limit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Read retained decisions in append order, including the rotated log. */
export async function* readAiDecisions(): AsyncGenerator<any> {
  // Open both files before yielding so an export keeps its view through rotation.
  const files: fs.ReadStream[] = [];
  try {
    for (const name of [DECISIONS_FILE + '.1', DECISIONS_FILE]) {
      let fd: number;
      try { fd = fs.openSync(name, 'r'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      files.push(fs.createReadStream(name, { fd, encoding: 'utf-8' }));
    }
    for (const file of files) {
      const lines = createInterface({ input: file, crlfDelay: Infinity });
      for await (const line of lines) {
        let decision: any;
        try { decision = JSON.parse(line); } catch { continue; }
        if (decision && typeof decision === 'object') yield decision;
      }
    }
  } finally {
    for (const file of files) file.destroy();
  }
}
