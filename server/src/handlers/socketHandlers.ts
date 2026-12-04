import { Server, Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { RoomManager } from '../services/RoomManager';
import { GameRoom } from '../services/GameRoom';
import { createUser, findUserByUsername, findUserById, saveGameRecord } from '../db/database';
import { fetchAvailableAiModels, normalizeAiSelection } from '../engine/llmAi';
import { runCoachAnalysis } from '../engine/aiCoach';
import { GamePhase, type AiDifficulty, type AiProvider } from '../../../shared/types';

const JWT_SECRET = process.env.JWT_SECRET || 'oowsp-game-server-secret-2024';

/** Basic shape/length validation for client-supplied credentials and room
 * names: keeps oversized or malformed payloads out of the store and the
 * room list. */
function validName(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= max;
}
const roomManager = new RoomManager();

// Keep a room alive for a while after every human drops, so a brief network
// outage does not destroy an in-progress match.
const WAITING_ROOM_REAP_DELAY = 60000;
const PLAYING_ROOM_REAP_DELAY = 180000;
const roomReapTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
// Per-user cooldown for the AI coach (each click triggers a paid cloud call).
const coachLastCallByUser: Map<string, number> = new Map();

function cancelRoomReap(roomId: string) {
  const timer = roomReapTimers.get(roomId);
  if (timer) {
    clearTimeout(timer);
    roomReapTimers.delete(roomId);
  }
}

function scheduleRoomReap(io: Server, roomId: string, delay: number) {
  cancelRoomReap(roomId);
  const timer = setTimeout(() => {
    roomReapTimers.delete(roomId);
    const room = roomManager.getRoom(roomId);
    if (!room) return;
    if (room.getConnectedHumanCount() > 0) return; // someone came back
    for (const spectatorSocket of room.removeAllSpectators()) {
      spectatorSocket.leave(roomId);
      spectatorSocket.currentRoomId = undefined;
      try { spectatorSocket.emit('spectator_removed'); } catch {}
    }
    room.clearPlayers();
    roomManager.removeRoom(roomId);
    io.emit('room_list', roomManager.getRoomList());
    console.log(`[room] reaped empty room ${roomId} after ${Math.round(delay / 1000)}s grace`);
  }, delay);
  roomReapTimers.set(roomId, timer);
}

interface AuthSocket extends Socket {
  userId?: string;
  username?: string;
  currentRoomId?: string;
}

export function setupSocketHandlers(io: Server) {
  io.on('connection', (socket: AuthSocket) => {
    console.log(`Client connected: ${socket.id}`);

    socket.on('login', async (data: { username: string; password: string }) => {
      try {
        if (!validName(data?.username, 32) || typeof data?.password !== 'string' || !data.password) {
          socket.emit('login_error', { message: '用户名或密码格式不正确' });
          return;
        }
        const user = findUserByUsername(data.username);
        if (!user) {
          socket.emit('login_error', { message: '用户不存在' });
          return;
        }
        const valid = await bcrypt.compare(data.password, user.password_hash);
        if (!valid) {
          socket.emit('login_error', { message: '密码错误' });
          return;
        }
        const token = jwt.sign({ userId: user.id, username: user.username }, JWT_SECRET, { expiresIn: '24h' });
        socket.userId = user.id;
        socket.username = user.username;
        socket.emit('login_success', { token, userId: user.id, username: user.username, level: user.level });
      } catch (e: any) {
        socket.emit('login_error', { message: e.message });
      }
    });

    socket.on('register', async (data: { username: string; password: string }) => {
      try {
        if (!validName(data?.username, 32) || typeof data?.password !== 'string'
          || data.password.length < 1 || data.password.length > 72) {
          socket.emit('register_error', { message: '用户名或密码格式不正确' });
          return;
        }
        const existing = findUserByUsername(data.username);
        if (existing) {
          socket.emit('register_error', { message: '用户名已存在' });
          return;
        }
        const hash = await bcrypt.hash(data.password, 10);
        const id = createUser(data.username, hash);
        const token = jwt.sign({ userId: id, username: data.username }, JWT_SECRET, { expiresIn: '24h' });
        socket.userId = id;
        socket.username = data.username;
        socket.emit('register_success', { token, userId: id, username: data.username, level: 2 });
      } catch (e: any) {
        socket.emit('register_error', { message: e.message });
      }
    });

    socket.on('auth_token', (data: { token: string }) => {
      try {
        const decoded: any = jwt.verify(data.token, JWT_SECRET);
        // Validate the user still exists BEFORE authenticating the socket:
        // a stale token for a deleted user must not leave a live userId.
        const user = findUserById(decoded.userId);
        if (!user) {
          socket.emit('auth_error', { message: 'Token无效' });
          return;
        }
        socket.userId = user.id;
        socket.username = user.username;
        socket.emit('auth_success', { userId: user.id, username: user.username, level: user.level });
      } catch (e) {
        socket.emit('auth_error', { message: 'Token无效' });
      }
    });

    socket.on('get_ai_models', async (data: { provider?: AiProvider; requestId?: number }) => {
      const provider = normalizeAiSelection(data.provider, undefined).provider;
      if (!socket.userId) {
        socket.emit('ai_models_result', {
          provider,
          requestId: data.requestId,
          models: [],
          error: '请先登录',
        });
        return;
      }
      try {
        const models = await fetchAvailableAiModels(provider);
        socket.emit('ai_models_result', { provider, requestId: data.requestId, models });
      } catch (error: any) {
        console.warn(`[AI models] ${provider}: ${error?.message || 'request failed'}`);
        socket.emit('ai_models_result', {
          provider,
          requestId: data.requestId,
          models: [],
          error: '无法获取模型列表，请检查服务配置',
        });
      }
    });

    socket.on('create_room', (data: { name: string; password?: string; aiProvider?: AiProvider; aiModel?: string; maxRounds?: number; maxMinutes?: number; tripleDoublePenalty?: boolean; aiUseLLM?: boolean }) => {
      if (!socket.userId) {
        socket.emit('error', { message: '请先登录' });
        return;
      }
      if (!validName(data?.name, 40)) {
        socket.emit('error', { message: '房间名称格式不正确' });
        return;
      }
      const aiModelSelection = normalizeAiSelection(data.aiProvider, data.aiModel);
      // Pure-local difficulty tiers are the default. LLM decisions are opt-in.
      const aiUseLLM = data.aiUseLLM === true;
      // All rooms share one uniform AI difficulty (user decision 2026-12-03):
      // the strongest local profile. The engine keeps its tier machinery for
      // evaluation tooling; room creation no longer selects it.
      const difficulty: AiDifficulty = 'high';
      // A model is only required when the room actually uses LLM decisions.
      if (aiUseLLM && !aiModelSelection.model) {
        socket.emit('error', { message: '请选择 AI 模型' });
        return;
      }
      const room = roomManager.createRoom(data.name, socket.userId, data.password || '', aiModelSelection, aiUseLLM, difficulty);
      const bounded = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10000 ? value : 0;
      room.competition = { maxRounds: bounded(data.maxRounds), maxMinutes: bounded(data.maxMinutes), tripleDoublePenalty: data.tripleDoublePenalty === true };
      socket.emit('room_created', room.toRoomInfo());
      // Everyone in the lobby sees the new room immediately, not just its creator.
      io.emit('room_list', roomManager.getRoomList());
    });

    socket.on('join_room', (data: { roomId: string; password?: string }) => {
      if (!socket.userId) {
        socket.emit('error', { message: '请先登录' });
        return;
      }

      if (socket.currentRoomId === data.roomId) {
        const currentRoom = roomManager.getRoom(data.roomId);
        if (currentRoom) {
          if (currentRoom.hasSpectator(socket.userId)) {
            socket.emit('error', { message: '当前正在观战，不能作为玩家加入' });
            return;
          }
          const user = findUserById(socket.userId);
          const idx = currentRoom.addPlayer(socket.userId, socket.username || 'Player', user?.level || 2, socket);
          cancelRoomReap(currentRoom.id);
          socket.emit('room_joined', { room: currentRoom.toRoomInfo(), seatIndex: idx });
          if (!currentRoom.state || currentRoom.state.phase === GamePhase.Waiting) {
            currentRoom.syncWaitingState();
          } else {
            currentRoom.broadcastState();
            socket.emit('your_cards', currentRoom.getHand(socket.userId));
          }
        }
        return;
      }

      if (socket.currentRoomId) {
        handleLeaveRoom(socket, io, false);
      }

      const room = roomManager.getRoom(data.roomId);
      if (!room) {
        socket.emit('error', { message: '房间不存在' });
        return;
      }

      // Reconnecting players already authenticated into this room, so the room
      // password must not block them from resuming their seat.
      const alreadyInRoom = room.hasPlayer(socket.userId);
      if (!alreadyInRoom && room.password && room.password !== (data.password || '')) {
        socket.emit('error', { message: '房间密码错误' });
        return;
      }

      const wasWaiting = !room.state || room.state.phase === GamePhase.Waiting;
      const user = findUserById(socket.userId);
      const idx = room.addPlayer(socket.userId, socket.username || 'Player', user?.level || 2, socket);
      if (idx < 0) {
        socket.emit('error', { message: '房间已满' });
        return;
      }

      socket.join(room.id);
      socket.currentRoomId = room.id;
      cancelRoomReap(room.id);

      socket.emit('room_joined', { room: room.toRoomInfo(), seatIndex: idx });
      if (!alreadyInRoom && wasWaiting) {
        io.to(room.id).emit('player_joined', {
          playerId: socket.userId,
          playerName: socket.username,
          seatIndex: idx,
        });
      }

      if (wasWaiting) {
        // Keep the room in the seating phase until the host explicitly starts.
        room.syncWaitingState();
      } else {
        // Resume an in-progress game without resetting phase, hands or turn.
        room.broadcastState();
        socket.emit('your_cards', room.getHand(socket.userId));
        io.to(room.id).emit('player_rejoined', {
          playerId: socket.userId,
          playerName: socket.username,
          seatIndex: idx,
        });
      }
      console.log(`[room] ${alreadyInRoom ? 'resume' : 'join'} room=${room.id} user=${socket.userId} seat=${idx} phase=${room.state?.phase}`);
    });

    socket.on('join_spectator', (data: { roomId: string; password?: string }) => {
      if (!socket.userId) {
        socket.emit('error', { message: '请先登录' });
        return;
      }
      if (socket.currentRoomId && socket.currentRoomId !== data.roomId) {
        handleLeaveRoom(socket, io);
      }
      const room = roomManager.getRoom(data.roomId);
      if (!room) {
        socket.emit('error', { message: '房间不存在' });
        return;
      }
      const isCurrentSpectator = socket.currentRoomId === room.id && room.hasSpectator(socket.userId);
      if (!isCurrentSpectator && room.password && room.password !== (data.password || '')) {
        socket.emit('error', { message: '房间密码错误' });
        return;
      }
      const result = room.addSpectator(socket.userId, socket.username || '观战者', socket);
      if (!result.success) {
        socket.emit('error', { message: result.error });
        return;
      }
      socket.join(room.id);
      socket.currentRoomId = room.id;
      socket.emit('spectator_joined', { room: room.toRoomInfo() });
      io.emit('room_list', roomManager.getRoomList());
    });

    socket.on('move_player_seat', (data: { playerId?: string; targetSeatIndex?: number }) => {
      if (!socket.userId || !socket.currentRoomId || !data.playerId || !Number.isInteger(data.targetSeatIndex)) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      const result = room.movePlayerToSeat(socket.userId, data.playerId, data.targetSeatIndex as number);
      if (!result.success) socket.emit('error', { message: result.error });
    });

    socket.on('start_room', () => {
      if (!socket.userId || !socket.currentRoomId) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      const result = room.startByOwner(socket.userId);
      if (!result.success) socket.emit('error', { message: result.error });
      else io.emit('room_list', roomManager.getRoomList());
    });

    socket.on('kick_spectator', (data: { spectatorId?: string }) => {
      if (!socket.userId || !socket.currentRoomId || !data.spectatorId) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      const result = room.removeSpectatorByOwner(socket.userId, data.spectatorId);
      if (!result.success) {
        socket.emit('error', { message: result.error });
        return;
      }
      result.socket?.leave(room.id);
      if (result.socket) result.socket.currentRoomId = undefined;
      result.socket?.emit('spectator_removed');
      io.emit('room_list', roomManager.getRoomList());
    });

    socket.on('leave_room', () => {
      handleLeaveRoom(socket, io);
    });

    socket.on('room_list', () => {
      socket.emit('room_list', roomManager.getRoomList());
    });

    socket.on('arrange_hand', (reply: unknown) => {
      if (typeof reply !== 'function' || !socket.userId || !socket.currentRoomId) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      // Reply privately to the requesting player, never broadcast their hand.
      reply(room.getArrangedHand(socket.userId));
    });

    socket.on('hint', (data?: { currentCardIds?: number[] }) => {
      if (!socket.userId || !socket.currentRoomId) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      const currentCardIds = Array.isArray(data?.currentCardIds)
        ? data.currentCardIds.filter(Number.isInteger)
        : [];
      const result = room.requestHint(socket.userId, currentCardIds);
      if (result) socket.emit('hint_result', result);
    });

    socket.on('declare_play', (data: { cards: any[] }, reply: any) => {
      if (typeof reply !== 'function') return;
      const room = socket.currentRoomId && roomManager.getRoom(socket.currentRoomId);
      reply(room && socket.userId ? room.getPlayDeclarations(socket.userId, data.cards) : []);
    });

    socket.on('play_cards', (data: { cards: any[]; declaration?: any }) => {
      if (!socket.userId || !socket.currentRoomId) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      const result = room.playCards(socket.userId, data?.cards, data?.declaration);
      if (!result.success) {
        socket.emit('error', { message: result.error });
      }
    });

    socket.on('pass', () => {
      if (!socket.userId || !socket.currentRoomId) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      const result = room.handlePass(socket.userId);
      if (!result.success) {
        socket.emit('error', { message: result.error });
      }
    });

    socket.on('request_my_cards', () => {
      if (!socket.userId || !socket.currentRoomId) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      socket.emit('your_cards', room.getHand(socket.userId));
    });

    socket.on('start_next_round', () => {
      if (!socket.userId || !socket.currentRoomId) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      const result = room.startNextRound(socket.userId);
      if (!result.success) socket.emit('error', { message: result.error });
    });

    socket.on('return_tribute', (data: { card?: any }) => {
      if (!socket.userId || !socket.currentRoomId || !data.card) return;
      const room = roomManager.getRoom(socket.currentRoomId);
      if (!room) return;
      const result = room.returnTribute(socket.userId, data.card);
      if (!result.success) socket.emit('error', { message: result.error });
    });


    socket.on('coach_analyze', async (data: { token?: string; games?: number; decisions?: number; baseUrl?: string; apiKey?: string; model?: string }) => {
      if (!socket.userId) {
        socket.emit('coach_error', { message: '请先登录' });
        return;
      }
      const cooldownMs = (Number(process.env.COACH_COOLDOWN_SEC) || 60) * 1000;
      const key = socket.userId;
      const now = Date.now();
      const last = coachLastCallByUser.get(key) || 0;
      if (now - last < cooldownMs) {
        socket.emit('coach_error', { message: `请求过于频繁，请 ${Math.ceil((cooldownMs - (now - last)) / 1000)} 秒后再试` });
        return;
      }
      // Reserve the slot immediately so concurrent clicks cannot double-charge.
      coachLastCallByUser.set(key, now);
      socket.emit('coach_progress', { message: '正在调用云端模型分析…' });
      try {
        const result = await runCoachAnalysis({
          token: data?.token, games: data?.games, decisions: data?.decisions,
          baseUrl: data?.baseUrl, apiKey: data?.apiKey, model: data?.model,
        });
        if (result.ok) {
          socket.emit('coach_result', { report: result.report, raw: result.raw, meta: result.meta });
        } else {
          // A rejected request (bad token / no data) should not consume the
          // cooldown, so the user can fix and retry.
          coachLastCallByUser.set(key, last);
          socket.emit('coach_error', { message: result.error || '分析失败' });
        }
      } catch (error: any) {
        coachLastCallByUser.set(key, last);
        console.error('[coach] analysis failed', error?.message || error);
        socket.emit('coach_error', { message: error?.message || '分析失败' });
      }
    });

    socket.on('disconnect', () => {
      handleLeaveRoom(socket, io, true);
      console.log(`Client disconnected: ${socket.id}`);
    });
  });
}

function handleLeaveRoom(socket: AuthSocket, io: Server, transient = false) {
  if (!socket.userId || !socket.currentRoomId) return;
  const roomId = socket.currentRoomId;
  const room = roomManager.getRoom(roomId);
  if (!room) {
    socket.currentRoomId = undefined;
    return;
  }

  if (room.hasSpectator(socket.userId)) {
    room.removeSpectator(socket.userId);
    socket.leave(roomId);
    socket.currentRoomId = undefined;
    io.emit('room_list', roomManager.getRoomList());
    return;
  }

  // A transient disconnect keeps the seat (with a grace period) so the player
  // can resume; an explicit leave frees the waiting seat immediately.
  const ok = transient
    ? room.markPlayerOffline(socket.userId, socket)
    : room.removePlayer(socket.userId, socket);
  socket.leave(roomId);
  socket.currentRoomId = undefined;
  if (!ok) return;

  if (!transient) {
    io.to(roomId).emit('player_left', {
      playerId: socket.userId,
      playerName: socket.username,
    });
    if (room.state && room.state.phase !== GamePhase.Waiting) {
      room.broadcastState();
    }
  }

  if (room.getConnectedHumanCount() === 0) {
    const waiting = !room.state || room.state.phase === GamePhase.Waiting;
    scheduleRoomReap(io, roomId, waiting ? WAITING_ROOM_REAP_DELAY : PLAYING_ROOM_REAP_DELAY);
    console.log(`[room] no humans online room=${roomId} phase=${room.state?.phase} reason=${transient ? 'disconnect' : 'leave'}; reap scheduled`);
  } else {
    cancelRoomReap(roomId);
  }
  io.emit('room_list', roomManager.getRoomList());
}
