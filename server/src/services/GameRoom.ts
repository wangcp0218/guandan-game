import { v4 as uuidv4 } from 'uuid';
import {
  Card, GamePhase, GameState, PlayerInfo, CardPattern, PatternType,
  RoundResult, Rank, Suit, ChatMessage, AiModelSelection, SpectatorInfo, SpectatorHands, TributeExchange, AiDifficulty,
} from '../../../shared/types';
import { createDeck, shuffleDeck, dealCards, sortCards, isJoker, effectiveRank } from '../engine/card';
import { identifyPattern, isValidPlay, declarePatterns } from '../engine/patterns';
import { canBeat, canFreePlay } from '../engine/compare';
import { arrangeHand } from '../engine/arrangeHand';
import { getTeam, getLevelDelta, canResistTribute, selectTributeCard, selectReturnTributeCard, isValidReturnTributeCard } from '../engine/rules';
import type { AiDecisionTrace } from '../engine/ai';
import { teammatePolicyFor, teammateRules } from '../engine/teammate';
import { enabledOpponentTactics, findSmartPlay, generateLegalPlays, opponentControlStreak, opponentPolicyFor, orderHintPlays } from '../engine/ai';
import type { AiDecisionContext, AiRecentAction, AiStrategyPlan, AiStrategyMemory } from '../engine/llmAi';
import { DEFAULT_AI_SELECTION } from '../engine/llmAi';
import { recordAiDecision } from '../engine/aiTelemetry';
import { findUserById, saveGameRecord, updateUserLevel, appendAiDecisions } from '../db/database';

const MAX_PLAYERS = 4;
const PLAYER_ACTION_TIMEOUT = 30_000;
const tacticReasons = {
  ...teammateRules,
  small_bomb_attack: 'A', break_streak: 'B', attack_lead: 'C', support_partner: 'C',
} as const;
interface TacticReview {
  tactic: string;
  reason: string;
  before: string;
  after: string;
  hand: Card[];
  played: Card[];
  counts: number[];
  leader: number;
  streak: number;
  nextLeads: number[];
  wonLead: boolean | null;
  ranks?: number[];
  netLevels?: number;
}
// Keep a disconnected player's waiting-room seat reserved briefly so a flaky
// network reconnect restores the same seat instead of reshuffling teams.
const WAITING_DISCONNECT_GRACE = 60000;

export class GameRoom {
  id: string;
  name: string;
  password: string;
  ownerId: string;
  players: { id: string; name: string; level: number; socket: any; isAI: boolean }[] = [];
  private seatAssignments: Array<string | null> = Array(MAX_PLAYERS).fill(null);
  private spectators: Map<string, { id: string; name: string; socket: any }> = new Map();
  state: GameState | null = null;
  hands: Map<string, Card[]> = new Map();
  rankings: { playerId: string; rank: number }[] = [];
  currentLevel: number = Rank.Two;
  turnTimer: ReturnType<typeof setTimeout> | null = null;
  private turnGeneration = 0;
  private preparedPlay: CardPattern | null | undefined;
  private preparedTrace?: AiDecisionTrace;
  recentActions: AiRecentAction[] = [];
  private aiStrategyMemory = new Map<string, AiStrategyMemory>();
  private publicActionHistory: AiRecentAction[] = [];
  private roundReplay: string[] = [];
  roundNumber: number = 0;
  teamLevels: [Rank, Rank] = [Rank.Two, Rank.Two];
  leadingTeam: 0 | 1 = 0;
  private reportedCounts = new Map<string, number>();
  private waitingGraceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  competition = { maxRounds: 0, maxMinutes: 0, tripleDoublePenalty: false };
  private matchStartedAt = 0;
  private consecutiveDoubles: [number, number] = [0, 0];
  aiModelSelection: AiModelSelection;
  aiUseLLM: boolean;
  difficulty: AiDifficulty = 'normal';
  /** Compact per-decision trace for this round; flushed at endRound. */
  private roundAiDecisions: (Record<string, unknown> & { review?: TacticReview })[] = [];

  constructor(
    name: string,
    ownerId: string,
    password: string = '',
    aiModelSelection: AiModelSelection = DEFAULT_AI_SELECTION,
    aiUseLLM: boolean = true,
    difficulty: AiDifficulty = 'normal',
  ) {
    this.id = uuidv4();
    this.name = name;
    this.password = password;
    this.aiModelSelection = aiModelSelection;
    // LLM-assisted decisions are the default; rooms may explicitly opt out.
    this.aiUseLLM = aiUseLLM;
    this.difficulty = difficulty;
    this.ownerId = ownerId;
  }

  addPlayer(id: string, name: string, level: number, socket: any, isAI: boolean = false): number {
    const existingIdx = this.players.findIndex(p => p.id === id);
    if (existingIdx >= 0) {
      const existing = this.players[existingIdx];
      existing.name = name;
      existing.level = level;
      existing.socket = socket;
      existing.isAI = isAI;
      // Reconnected: cancel any pending waiting-room seat release.
      const graceTimer = this.waitingGraceTimers.get(id);
      if (graceTimer) {
        clearTimeout(graceTimer);
        this.waitingGraceTimers.delete(id);
      }
      if (this.state) {
        const statePlayer = this.state.players.find(p => p.id === id);
        if (statePlayer) statePlayer.isOnline = true;
      }
      if (!this.state || this.state.phase === GamePhase.Waiting) {
        this.syncWaitingState();
      }
      return this.seatAssignments.indexOf(id);
    }

    if (this.players.length >= MAX_PLAYERS) return -1;
    this.players.push({ id, name, level, socket, isAI });
    const seatIndex = this.seatAssignments.findIndex(seat => seat === null);
    if (seatIndex >= 0) this.seatAssignments[seatIndex] = id;
    if (!this.state || this.state.phase === GamePhase.Waiting) {
      this.syncWaitingState();
    }
    return seatIndex;
  }

  removePlayer(id: string, expectedSocket?: any): boolean {
    const player = this.players.find(p => p.id === id);
    // An old connection may disconnect after the player has reconnected.
    if (!player || (expectedSocket && player.socket !== expectedSocket)) return false;
    const isWaiting = !this.state || this.state.phase === GamePhase.Waiting;
    if (!isWaiting) {
      // Seats, teams and finish rankings must remain stable throughout a match.
      player.socket = null;
      if (this.state) {
        const statePlayer = this.state.players.find(p => p.id === id);
        if (statePlayer) statePlayer.isOnline = false;
      }
      return true;
    }
    this.players = this.players.filter(p => p.id !== id);
    if (isWaiting) {
      const seatIndex = this.seatAssignments.indexOf(id);
      if (seatIndex >= 0) this.seatAssignments[seatIndex] = null;
      if (this.ownerId === id) {
        this.ownerId = this.players.find(player => !player.isAI)?.id || '';
      }
      this.syncWaitingState();
    }
    return true;
  }

  /**
   * Handle a connection loss (not an explicit leave). During an active game the
   * seat is kept with `socket = null` so the match can be resumed. In the
   * waiting room the seat is reserved for a short grace period, then released.
   */
  markPlayerOffline(id: string, expectedSocket?: any): boolean {
    const player = this.players.find(p => p.id === id);
    // An old connection may disconnect after the player has reconnected.
    if (!player || (expectedSocket && player.socket !== expectedSocket)) return false;
    player.socket = null;
    if (this.state) {
      const statePlayer = this.state.players.find(p => p.id === id);
      if (statePlayer) statePlayer.isOnline = false;
    }
    const waiting = !this.state || this.state.phase === GamePhase.Waiting;
    if (waiting) {
      const existingTimer = this.waitingGraceTimers.get(id);
      if (existingTimer) clearTimeout(existingTimer);
      this.waitingGraceTimers.set(id, setTimeout(() => this.dropWaitingPlayer(id), WAITING_DISCONNECT_GRACE));
      this.syncWaitingState();
    } else {
      this.broadcastState();
    }
    return true;
  }

  private dropWaitingPlayer(id: string) {
    this.waitingGraceTimers.delete(id);
    const player = this.players.find(p => p.id === id);
    if (!player || player.socket) return; // reconnected in the meantime
    this.players = this.players.filter(p => p.id !== id);
    const seatIndex = this.seatAssignments.indexOf(id);
    if (seatIndex >= 0) this.seatAssignments[seatIndex] = null;
    if (this.ownerId === id) {
      this.ownerId = this.players.find(p => !p.isAI)?.id || '';
    }
    this.syncWaitingState();
  }

  getConnectedHumanCount(): number {
    return this.players.filter(player => !player.isAI && player.socket).length;
  }

  getPlayerCount(): number {
    return this.players.length;
  }

  getHumanPlayerCount(): number {
    return this.players.filter(p => !p.isAI).length;
  }

  hasPlayer(id: string): boolean {
    return this.players.some(p => p.id === id);
  }

  hasSpectator(id: string): boolean {
    return this.spectators.has(id);
  }

  addSpectator(id: string, name: string, socket: any): { success: boolean; error?: string } {
    if (!this.state || this.state.phase === GamePhase.Waiting) {
      return { success: false, error: '牌局尚未开始，不能观战' };
    }
    if (this.hasPlayer(id)) return { success: false, error: '你已在牌局中' };
    this.spectators.set(id, { id, name, socket });
    this.broadcastState();
    return { success: true };
  }

  removeSpectator(id: string) {
    if (!this.spectators.delete(id)) return;
    this.broadcastState();
  }

  removeAllSpectators(): any[] {
    const sockets = Array.from(this.spectators.values(), spectator => spectator.socket).filter(Boolean);
    this.spectators.clear();
    return sockets;
  }

  removeSpectatorByOwner(ownerId: string, spectatorId: string): { success: boolean; error?: string; socket?: any } {
    if (ownerId !== this.ownerId) return { success: false, error: '只有房主可以剔除观察者' };
    const spectator = this.spectators.get(spectatorId);
    if (!spectator) return { success: false, error: '观察者已离开' };
    this.spectators.delete(spectatorId);
    this.broadcastState();
    return { success: true, socket: spectator.socket };
  }

  clearPlayers() {
    this.players = [];
    this.seatAssignments = Array(MAX_PLAYERS).fill(null);
    this.spectators.clear();
    this.hands.clear();
    this.rankings = [];
    this.recentActions = [];
    this.publicActionHistory = [];
    this.roundReplay = [];
    this.roundAiDecisions = [];

    this.reportedCounts.clear();
    for (const timer of this.waitingGraceTimers.values()) clearTimeout(timer);
    this.waitingGraceTimers.clear();
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    this.state = null;
  }

  canStart(): boolean {
    return this.players.length === MAX_PLAYERS;
  }

  movePlayerToSeat(ownerId: string, playerId: string, targetSeatIndex: number): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.Waiting) {
      return { success: false, error: '牌局已开始，不能调整座位' };
    }
    if (ownerId !== this.ownerId) return { success: false, error: '只有房主可以排座' };
    if (!Number.isInteger(targetSeatIndex) || targetSeatIndex < 0 || targetSeatIndex >= MAX_PLAYERS) {
      return { success: false, error: '无效座位' };
    }
    const sourceSeatIndex = this.seatAssignments.indexOf(playerId);
    if (sourceSeatIndex < 0) return { success: false, error: '玩家不在房间中' };
    const targetPlayerId = this.seatAssignments[targetSeatIndex];
    this.seatAssignments[targetSeatIndex] = playerId;
    this.seatAssignments[sourceSeatIndex] = targetPlayerId;
    this.syncWaitingState();
    return { success: true };
  }

  startByOwner(ownerId: string): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.Waiting) {
      return { success: false, error: '牌局已经开始' };
    }
    if (ownerId !== this.ownerId) return { success: false, error: '只有房主可以开始牌局' };
    this.fillWithAI();
    if (!this.canStart()) return { success: false, error: '人数不足，无法开始牌局' };
    this.lockSeatsForGame();
    this.startGame();
    return { success: true };
  }

  fillWithAI() {
    const needed = MAX_PLAYERS - this.players.length;
    const aiNames = ['AI小明', 'AI小红', 'AI小刚', 'AI小亮'];
    for (let i = 0; i < needed; i++) {
      const aiId = `ai_${this.id}_${i}`;
      this.addPlayer(aiId, aiNames[i] || `AI${i+1}`, this.currentLevel, null, true);
    }
    if (!this.state || this.state.phase === GamePhase.Waiting) {
      this.syncWaitingState();
    }
  }

  getArrangedHand(playerId: string): CardPattern[] | null {
    if (!this.state || !this.hasPlayer(playerId)) return null;
    const { phase } = this.state;
    if (phase !== GamePhase.Playing && phase !== GamePhase.Tribute && phase !== GamePhase.ReturnTribute) return null;
    return arrangeHand(this.hands.get(playerId) || [], this.state.currentLevel);
  }

  requestHint(playerId: string, currentCardIds: number[] = []): { cards: Card[]; passed: boolean } | null {
    if (!this.state || this.state.phase !== GamePhase.Playing) return null;
    const playerIdx = this.players.findIndex(player => player.id === playerId);
    if (playerIdx < 0 || playerIdx !== this.state.currentPlayerIndex) return null;
    const cards = this.getHintCards(playerId, currentCardIds);
    // Only a legal follower with no response may auto-pass. Leading must play.
    const passed = cards.length === 0
      && !canFreePlay(this.state.lastPlay, this.state.passCount)
      && this.handlePass(playerId).success;
    return { cards, passed };
  }

  getHintCards(playerId: string, currentCardIds: number[] = []): Card[] {
    if (!this.state || this.state.phase !== GamePhase.Playing) return [];
    const playerIdx = this.players.findIndex(p => p.id === playerId);
    if (playerIdx !== this.state.currentPlayerIndex) return [];
    const hand = this.hands.get(playerId) || [];
    const isFreePlay = canFreePlay(this.state.lastPlay, this.state.passCount);
    const allPlays = generateLegalPlays(hand, this.state.currentLevel);
    let legalPlays = allPlays;
    if (!isFreePlay && this.state.lastPlay) {
      legalPlays = legalPlays.filter(pattern =>
        canBeat(pattern, this.state!.lastPlay!, this.state!.currentLevel)
      );
    }
    // A wildcard card set may have several legal declarations. The hint UI
    // selects physical cards only, so cycle each distinct card set once.
    const seenCardSets = new Set<string>();
    legalPlays = legalPlays.filter(pattern => {
      const key = pattern.cards.map(card => card.id).sort((a, b) => a - b).join(',');
      if (seenCardSets.has(key)) return false;
      seenCardSets.add(key);
      return true;
    });
    if (legalPlays.length === 0) return [];

    // Order the cycle by the rule-based AI's preference: the first hint is the
    // heuristic's own play, later presses walk progressively weaker options.
    legalPlays = orderHintPlays(legalPlays, hand, this.state.currentLevel, isFreePlay, allPlays);

    const selectionKey = [...currentCardIds].sort((a, b) => a - b).join(',');
    const currentIndex = legalPlays.findIndex(pattern =>
      pattern.cards.map(card => card.id).sort((a, b) => a - b).join(',') === selectionKey
    );
    const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % legalPlays.length : 0;
    return legalPlays[nextIndex].cards;
  }

  startGame() {
    this.lockSeatsForGame();
    const previousRankings = this.roundNumber > 0 ? [...this.rankings] : [];
    this.roundNumber++;
    this.aiStrategyMemory.clear();
    if (!this.matchStartedAt) this.matchStartedAt = Date.now();
    this.reportedCounts.clear();
    const deck = shuffleDeck(createDeck());
    this.roundReplay = [];
    const dealt = dealCards(deck, MAX_PLAYERS);
    this.hands.clear();
    this.rankings = [];
    this.recentActions = [];
    this.publicActionHistory = [];
    this.roundAiDecisions = [];

    for (let i = 0; i < MAX_PLAYERS; i++) {
      const player = this.players[i];
      this.hands.set(player.id, sortCards(dealt[i], this.currentLevel));
    }

    this.state = {
      roomId: this.id,
      ownerId: this.ownerId,
      spectators: this.getSpectatorList(),
      phase: GamePhase.Waiting,
      currentLevel: this.currentLevel,
      teamLevels: [...this.teamLevels],
      leadingTeam: this.leadingTeam,
      players: this.players.map((p, i) => ({
        id: p.id,
        name: p.name,
        level: p.level,
        seatIndex: i,
        cardCount: this.hands.get(p.id)?.length || 0,
        isAI: p.isAI,
        isReady: p.isAI,
        isOnline: p.isAI || !!p.socket,
      })),
      currentPlayerIndex: 0,
      actionDeadline: null,
      lastPlay: null,
      lastPlayPlayerIndex: -1,
      passCount: 0,
      tributeTo: null,
      tributeCard: null,
      returnTributeCards: null,
      tributeExchanges: [],
      tributeResisted: false,
      tributeLeadPlayerId: null,
      redHeartIndex: -1,
      roundNumber: this.roundNumber,
    };

    this.emitHands();
    if (previousRankings.length === MAX_PLAYERS) {
      this.startTributePhase(previousRankings);
    } else {
      this.startPlayingPhase(Math.floor(Math.random() * MAX_PLAYERS));
    }
  }

  getHand(playerId: string): Card[] {
    return [...(this.hands.get(playerId) || [])];
  }

  syncWaitingState() {
    this.state = {
      roomId: this.id,
      ownerId: this.ownerId,
      spectators: this.getSpectatorList(),
      phase: GamePhase.Waiting,
      currentLevel: this.currentLevel,
      teamLevels: [...this.teamLevels],
      leadingTeam: this.leadingTeam,
      players: this.players.map(p => ({
        id: p.id,
        name: p.name,
        level: p.level,
        seatIndex: this.seatAssignments.indexOf(p.id),
        cardCount: this.hands.get(p.id)?.length || 0,
        isAI: p.isAI,
        isReady: p.isAI,
        isOnline: p.isAI || !!p.socket,
      })),
      currentPlayerIndex: 0,
      actionDeadline: null,
      lastPlay: null,
      lastPlayPlayerIndex: -1,
      passCount: 0,
      tributeTo: null,
      tributeCard: null,
      returnTributeCards: null,
      tributeExchanges: [],
      tributeResisted: false,
      tributeLeadPlayerId: null,
      redHeartIndex: -1,
      roundNumber: this.roundNumber,
    };

    this.broadcastState();
  }

  private lockSeatsForGame() {
    const orderedPlayers = this.seatAssignments
      .map(playerId => this.players.find(player => player.id === playerId) || null)
      .filter((player): player is { id: string; name: string; level: number; socket: any; isAI: boolean } => player !== null);
    if (orderedPlayers.length === MAX_PLAYERS) this.players = orderedPlayers;
  }

  private startPlayingPhase(leadPlayerIndex: number = 0) {
    if (!this.state) return;
    this.roundReplay = [
      `本局级牌：${this.replayRank(this.currentLevel)}`,
      '起始手牌（进贡、还贡完成后）',
      ...this.players.map(player => `${player.name}：${sortCards(
        this.hands.get(player.id) || [], this.currentLevel,
      ).map(card => this.replayCard(card)).join(' ')}`),
      '',
      '出牌记录',
    ];
    this.state.phase = GamePhase.Playing;
    this.state.currentPlayerIndex = leadPlayerIndex;
    this.broadcastState();
    this.startTurn();
  }

  private startTributePhase(previousRankings: { playerId: string; rank: number }[]) {
    if (!this.state) return;
    const first = previousRankings.find(item => item.rank === 1);
    const second = previousRankings.find(item => item.rank === 2);
    const last = previousRankings.find(item => item.rank === 4);
    if (!first || !second || !last) {
      this.startPlayingPhase(0);
      return;
    }

    const firstSeat = this.players.findIndex(player => player.id === first.playerId);
    const firstTeam = getTeam(firstSeat);
    const isDoubleDown = getTeam(this.players.findIndex(player => player.id === second.playerId)) === firstTeam;
    // Double-down losers are tied, so there is no third-place player.
    const contributors = isDoubleDown
      ? previousRankings.filter(item => item.playerId !== first.playerId && item.playerId !== second.playerId)
      : [last];
    const contributorHands = contributors.flatMap(item => this.hands.get(item.playerId) || []);

    this.state.phase = GamePhase.Tribute;
    this.state.tributeResisted = canResistTribute(contributorHands);
    this.state.tributeLeadPlayerId = this.state.tributeResisted ? first.playerId : null;

    if (this.state.tributeResisted) {
      this.state.currentPlayerIndex = firstSeat;
      this.broadcastEvent('tribute_resisted', {
        playerIds: contributors.map(item => item.playerId),
        leadPlayerId: first.playerId,
      });
      this.startPlayingPhase(firstSeat);
      return;
    }

    const tributeCards = contributors.map(contributor => ({
      contributor,
      card: selectTributeCard(this.hands.get(contributor.playerId) || [], this.currentLevel),
    }));
    if (tributeCards.some(item => !item.card)) {
      this.startPlayingPhase(firstSeat);
      return;
    }

    let pairings: Array<{ fromPlayerId: string; toPlayerId: string; card: Card }>;
    if (!isDoubleDown) {
      pairings = [{ fromPlayerId: last.playerId, toPlayerId: first.playerId, card: tributeCards[0].card! }];
    } else {
      const [left, right] = tributeCards as [
        { contributor: { playerId: string; rank: number }; card: Card },
        { contributor: { playerId: string; rank: number }; card: Card },
      ];
      const leftRank = effectiveRank(left.card.rank, this.currentLevel);
      const rightRank = effectiveRank(right.card.rank, this.currentLevel);
      let larger = left;
      let smaller = right;
      if (rightRank > leftRank) {
        larger = right;
        smaller = left;
      } else if (rightRank === leftRank) {
        // When both tribute cards have the same point, the upper winner's next seat
        // contributes to the upper winner; the other contributor goes to second place.
        const preferredSeat = (firstSeat + 1) % MAX_PLAYERS;
        if (this.players.findIndex(player => player.id === right.contributor.playerId) === preferredSeat) {
          larger = right;
          smaller = left;
        }
      }
      pairings = [
        { fromPlayerId: larger.contributor.playerId, toPlayerId: first.playerId, card: larger.card },
        { fromPlayerId: smaller.contributor.playerId, toPlayerId: second.playerId, card: smaller.card },
      ];
    }

    this.state.tributeLeadPlayerId = pairings[0].fromPlayerId;
    this.state.tributeExchanges = pairings.map(pairing => ({
      fromPlayerId: pairing.fromPlayerId,
      toPlayerId: pairing.toPlayerId,
      tributeCard: pairing.card,
      returnCard: null,
    }));
    this.state.tributeTo = this.players.findIndex(player => player.id === pairings[0].toPlayerId);
    this.state.tributeCard = pairings[0].card;

    for (const exchange of this.state.tributeExchanges) {
      this.transferCard(exchange.fromPlayerId, exchange.toPlayerId, exchange.tributeCard);
    }
    this.state.phase = GamePhase.ReturnTribute;
    this.updatePlayerCardCount();
    this.emitHands();
    this.broadcastEvent('tribute_given', { exchanges: this.state.tributeExchanges });
    this.advanceReturnTribute();
  }

  returnTribute(playerId: string, card: Card): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.ReturnTribute) {
      return { success: false, error: '当前不在还贡阶段' };
    }
    const exchange = this.state.tributeExchanges.find(item => item.returnCard === null);
    if (!exchange || exchange.toPlayerId !== playerId) {
      return { success: false, error: '还没有轮到你还贡' };
    }
    const hand = this.hands.get(playerId) || [];
    const actualCard = hand.find(item => item.id === card?.id);
    if (!actualCard) return { success: false, error: '手牌中没有这张牌' };
    if (!isValidReturnTributeCard(actualCard, this.currentLevel)) {
      return { success: false, error: '还贡只能选择牌点不超过10的牌' };
    }

    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    this.finishReturnTribute(exchange, actualCard);
    return { success: true };
  }

  private advanceReturnTribute() {
    if (!this.state || this.state.phase !== GamePhase.ReturnTribute) return;
    const exchange = this.state.tributeExchanges.find(item => item.returnCard === null);
    if (!exchange) {
      this.completeTribute();
      return;
    }

    const recipientIndex = this.players.findIndex(player => player.id === exchange.toPlayerId);
    const recipient = this.players[recipientIndex];
    this.state.currentPlayerIndex = recipientIndex;
    this.state.actionDeadline = recipient.isAI ? null : Date.now() + PLAYER_ACTION_TIMEOUT;
    this.broadcastState();
    if (recipient.isAI) {
      setTimeout(() => this.autoReturnTribute(exchange), 350);
    } else {
      this.turnTimer = setTimeout(() => this.autoReturnTribute(exchange), PLAYER_ACTION_TIMEOUT);
    }
  }

  private autoReturnTribute(exchange: TributeExchange) {
    if (!this.state || this.state.phase !== GamePhase.ReturnTribute || exchange.returnCard !== null) return;
    const card = selectReturnTributeCard(this.hands.get(exchange.toPlayerId) || [], this.currentLevel);
    if (!card) {
      this.broadcastEvent('error', { message: '没有符合≤10条件的还贡牌，无法继续还贡；请退出并重新创建房间' });
      return;
    }
    this.finishReturnTribute(exchange, card);
  }

  private finishReturnTribute(exchange: TributeExchange, card: Card) {
    if (!this.state) return;
    exchange.returnCard = card;
    this.transferCard(exchange.toPlayerId, exchange.fromPlayerId, card);
    this.state.returnTributeCards = this.state.tributeExchanges
      .map(item => item.returnCard)
      .filter((item): item is Card => item !== null);
    this.updatePlayerCardCount();
    this.emitHands();
    this.broadcastEvent('tribute_returned', {
      fromPlayerId: exchange.toPlayerId,
      toPlayerId: exchange.fromPlayerId,
      card,
    });
    this.advanceReturnTribute();
  }

  private completeTribute() {
    if (!this.state) return;
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    const leadIndex = Math.max(0, this.players.findIndex(player => player.id === this.state!.tributeLeadPlayerId));
    this.emitHands();
    this.startPlayingPhase(leadIndex);
  }

  private transferCard(fromPlayerId: string, toPlayerId: string, card: Card) {
    const fromHand = this.hands.get(fromPlayerId) || [];
    const cardIndex = fromHand.findIndex(item => item.id === card.id);
    if (cardIndex < 0) return;
    const [transferred] = fromHand.splice(cardIndex, 1);
    this.hands.set(fromPlayerId, sortCards(fromHand, this.currentLevel));
    this.hands.set(toPlayerId, sortCards([...(this.hands.get(toPlayerId) || []), transferred], this.currentLevel));
  }

  private startTurn() {
    if (!this.state) return;
    const generation = ++this.turnGeneration;
    this.preparedPlay = undefined;
    this.preparedTrace = undefined;
    if (this.turnTimer) clearTimeout(this.turnTimer);

    const currentPlayer = this.players[this.state.currentPlayerIndex];
    this.state.actionDeadline = Date.now() + PLAYER_ACTION_TIMEOUT;
    this.broadcastState();
    if (currentPlayer.isAI) {
      // Keep the same watchdog for every player. aiPlay snapshots the state,
      // so a delayed model response is ignored after this timeout advances it.
      this.turnTimer = setTimeout(() => this.handleTimeout(), PLAYER_ACTION_TIMEOUT);
      setTimeout(() => { if (this.turnGeneration === generation) void this.aiPlay(); }, 500);
    } else {
      this.turnTimer = setTimeout(() => this.handleTimeout(), PLAYER_ACTION_TIMEOUT);
    }
  }

  getPlayDeclarations(playerId: string, cards: Card[]): CardPattern[] {
    if (!this.state || this.state.phase !== GamePhase.Playing || this.players[this.state.currentPlayerIndex]?.id !== playerId) return [];
    if (!Array.isArray(cards) || new Set(cards.map(card => card.id)).size !== cards.length) return [];
    const hand = this.hands.get(playerId) || [];
    const actual = cards.map(card => hand.find(item => item.id === card.id));
    if (actual.some(card => !card)) return [];
    return declarePatterns(actual as Card[], this.currentLevel).filter(pattern => canBeat(pattern, this.state!.lastPlay, this.currentLevel));
  }

  playCards(playerId: string, cards: Card[], declaration?: { type: PatternType; rank: Rank }): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.Playing) {
      return { success: false, error: '游戏未在进行中' };
    }

    const playerIdx = this.players.findIndex(p => p.id === playerId);
    if (playerIdx !== this.state.currentPlayerIndex) {
      return { success: false, error: '不是你的回合' };
    }

    const hand = this.hands.get(playerId) || [];
    if (!Array.isArray(cards) || cards.length === 0) return { success: false, error: '请先选牌' };

    if (new Set(cards.map(card => card.id)).size !== cards.length) return { success: false, error: '不能重复选择同一张牌' };
    const handCardIds = new Set(hand.map(c => c.id));
    for (const c of cards) {
      if (!handCardIds.has(c.id)) {
        return { success: false, error: '手牌中没有这张牌' };
      }
    }

    cards = cards.map(card => hand.find(item => item.id === card.id)!);
    const pattern = declaration
      ? this.getPlayDeclarations(playerId, cards).find(item => item.type === declaration.type && item.rank === declaration.rank)
      : identifyPattern(cards, this.state.currentLevel);
    if (!pattern) {
      return { success: false, error: '无效的牌型' };
    }

    const isFreePlay = canFreePlay(this.state.lastPlay, this.state.passCount);
    if (!isFreePlay && this.state.lastPlay) {
      if (!canBeat(pattern, this.state.lastPlay, this.state.currentLevel)) {
        return { success: false, error: '打不过上家的牌' };
      }
    }

    if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
    for (const c of cards) {
      const idx = hand.findIndex(h => h.id === c.id);
      if (idx >= 0) hand.splice(idx, 1);
    }
    this.hands.set(playerId, hand);

    this.state.lastPlay = pattern;
    this.state.lastPlayPlayerIndex = playerIdx;
    this.state.passCount = 0;
    this.recordAiAction({
      seatIndex: playerIdx,
      action: 'play',
      pattern,
    });

    this.updatePlayerCardCount();
    this.broadcastEvent('player_played', {
      playerId,
      playerName: this.players[playerIdx].name,
      pattern,
    });
    this.emitHandToPlayer(playerId);

    const previousReport = this.reportedCounts.get(playerId);
    if (hand.length > 0 && hand.length <= 10
      && (previousReport === undefined || (hand.length <= 6 && previousReport > 6))) {
      this.reportedCounts.set(playerId, hand.length);
      this.broadcastEvent('card_count_report', { playerId, count: hand.length });
    }

    if (hand.length === 0) {
      const rank = this.rankings.length + 1;
      this.rankings.push({ playerId, rank });
      this.broadcastEvent('player_finish', { playerId, playerName: this.players[playerIdx].name, rank });

      const doubleWin = this.rankings.length === 2
        && getTeam(this.players.findIndex(p => p.id === this.rankings[0].playerId))
          === getTeam(this.players.findIndex(p => p.id === this.rankings[1].playerId));
      if (doubleWin || this.rankings.length >= MAX_PLAYERS - 1) {
        this.endRound();
        return { success: true };
      }

      // Keep the finishing play on the table. If nobody can beat it, the
      // finishing player's partner catches the trick and leads next.
      // startTurn broadcasts with the fresh actionDeadline; broadcasting here
      // too would push the stale deadline to every client first.
      this.advanceTurn();
      this.startTurn();
      return { success: true };
    }

    this.advanceTurn();
    this.startTurn();
    return { success: true };
  }

  handlePass(playerId: string): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.Playing) return { success: false, error: '游戏未在进行中' };
    if (this.players[this.state.currentPlayerIndex]?.id !== playerId) return { success: false, error: '不是你的回合' };

    if (!this.state.lastPlay) {
      return { success: false, error: '首轮必须出牌' };
    }

    if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }

    this.state.passCount++;
    const playerIdx = this.players.findIndex(player => player.id === playerId);
    this.recordAiAction({
      seatIndex: playerIdx,
      action: 'pass',
    });
    this.broadcastEvent('player_pass', { playerId });

    const trickWinnerIndex = this.state.lastPlayPlayerIndex;
    const trickWinnerFinished = this.hasPlayerFinished(trickWinnerIndex);
    const trickCleared = this.state.passCount >= this.getPassesNeededToClearTrick();
    if (trickCleared) {
      this.clearCurrentTrick();
    }

    if (trickCleared && trickWinnerFinished) {
      this.state.currentPlayerIndex = this.getCatchWindPlayerIndex(trickWinnerIndex);
    } else {
      this.advanceTurn();
    }
    // startTurn broadcasts with the fresh actionDeadline.
    if (trickCleared) {
      const leader = this.state.currentPlayerIndex;
      for (const { seat, review } of this.roundAiDecisions) {
        if (!review || review.nextLeads.length >= 3) continue;
        review.nextLeads.push(leader);
        review.wonLead ??= leader === seat;
      }
    }
    this.startTurn();
    return { success: true };
  }

  private advanceTurn() {
    if (!this.state) return;
    for (let offset = 1; offset <= MAX_PLAYERS; offset++) {
      const next = (this.state.currentPlayerIndex + offset) % MAX_PLAYERS;
      const player = this.players[next];
      if (player && !this.rankings.some(r => r.playerId === player.id)) {
        this.state.currentPlayerIndex = next;
        return;
      }
    }
  }

  private getActivePlayerCount(): number {
    return MAX_PLAYERS - this.rankings.length;
  }

  private getPassesNeededToClearTrick(): number {
    const lastPlayerFinished = this.hasPlayerFinished(this.state?.lastPlayPlayerIndex ?? -1);
    return Math.max(1, this.getActivePlayerCount() - (lastPlayerFinished ? 0 : 1));
  }

  private hasPlayerFinished(playerIndex: number): boolean {
    if (playerIndex < 0 || playerIndex >= this.players.length) return false;
    return this.rankings.some(ranking => ranking.playerId === this.players[playerIndex].id);
  }

  private getCatchWindPlayerIndex(finishedPlayerIndex: number): number {
    const partnerIndex = (finishedPlayerIndex + 2) % MAX_PLAYERS;
    if (!this.hasPlayerFinished(partnerIndex)) return partnerIndex;

    // The partner may already have gone out. In that case continue clockwise
    // from the partner to the first player who is still in the round.
    let next = (partnerIndex + 1) % MAX_PLAYERS;
    while (this.hasPlayerFinished(next)) {
      next = (next + 1) % MAX_PLAYERS;
    }
    return next;
  }

  private clearCurrentTrick() {
    if (!this.state) return;
    this.state.lastPlay = null;
    this.state.lastPlayPlayerIndex = -1;
    this.state.passCount = 0;
  }

  private replayRank(rank: number): string {
    const labels: Record<number, string> = {
      [Rank.Jack]: 'J', [Rank.Queen]: 'Q', [Rank.King]: 'K', [Rank.Ace]: 'A',
      [Rank.SmallJoker]: '小王', [Rank.BigJoker]: '大王',
    };
    return labels[rank] || String(rank);
  }

  private replayCard(card: Card): string {
    if (isJoker(card)) return this.replayRank(card.rank);
    const suits: Record<Suit, string> = {
      [Suit.Spade]: '♠️', [Suit.Heart]: '♥️', [Suit.Club]: '♣️', [Suit.Diamond]: '♦️',
    };
    const level = card.rank === this.currentLevel
      ? card.suit === Suit.Heart ? '（级牌·逢人配）' : '（级牌）'
      : '';
    return `${suits[card.suit]}${this.replayRank(card.rank)}${level}`;
  }

  private recordAiAction(action: AiRecentAction) {
    this.recentActions = [...this.recentActions.slice(-11), action];
    this.publicActionHistory.push(action);
    // Any actual action invalidates the previous plan; aiPlay installs a new
    // one only after a successful, unchanged model decision.
    this.aiStrategyMemory.delete(this.players[action.seatIndex]?.id);
    const playerName = this.players[action.seatIndex]?.name || '未知玩家';
    if (action.action === 'pass') {
      this.roundReplay.push(`${playerName}：不出`);
      return;
    }
    if (!action.pattern) return;
    const pattern = action.pattern;
    const resolvedRank = (card: Card) =>
      pattern.substitutions?.find(item => item.id === card.id)?.rank ?? card.rank;
    // Show the triple first in a full house (555KK), sequences from low to high.
    const ordered = [...pattern.cards].sort((a, b) => pattern.type === PatternType.TriplePair
      ? Number(resolvedRank(b) === pattern.rank) - Number(resolvedRank(a) === pattern.rank)
        || resolvedRank(a) - resolvedRank(b)
      : resolvedRank(a) - resolvedRank(b));
    const text = ordered.map(card => {
      const substitution = pattern.substitutions?.find(item => item.id === card.id);
      return this.replayCard(card) + (substitution
        ? `→${this.replayCard(substitution)}` : '');
    }).join(' ');
    this.roundReplay.push(`${playerName}：${text}`);
  }

  private getAiDecisionContext(playerIdx: number): AiDecisionContext {
    const partnerSeatIndex = (playerIdx + 2) % MAX_PLAYERS;
    return {
      strategyMemory: this.aiStrategyMemory.get(this.players[playerIdx]?.id),
      selfSeatIndex: playerIdx,
      partnerSeatIndex,
      lastPlayPlayerIndex: this.state?.lastPlayPlayerIndex ?? -1,
      roundNumber: this.roundNumber,
      teamLevels: [...this.teamLevels] as [number, number],
      leadingTeam: this.leadingTeam,
      players: this.players.map((player, seatIndex) => ({
        seatIndex,
        // Every player starts play with 27 cards after tribute. Counts can be
        // inferred from public plays even before a count announcement.
        cardCount: 27 - this.publicActionHistory.reduce((count, action) =>
          count + (action.seatIndex === seatIndex && action.action === 'play'
            ? action.pattern?.cards.length || 0 : 0), 0),
        finishRank: this.rankings.find(item => item.playerId === player.id)?.rank || null,
        relation: seatIndex === playerIdx
          ? 'self'
          : seatIndex === partnerSeatIndex
            ? 'partner'
            : 'opponent',
      })),
      recentActions: [...this.recentActions],
      actionHistory: [...this.publicActionHistory],
      passCount: this.state?.passCount || 0,
      publicTransfers: [
        ...(this.state?.tributeExchanges || []).map(exchange => ({
          fromSeat: this.players.findIndex(player => player.id === exchange.fromPlayerId),
          toSeat: this.players.findIndex(player => player.id === exchange.toPlayerId),
          card: exchange.tributeCard,
        })),
        ...(this.state?.tributeExchanges || []).flatMap(exchange => exchange.returnCard ? [{
          fromSeat: this.players.findIndex(player => player.id === exchange.toPlayerId),
          toSeat: this.players.findIndex(player => player.id === exchange.fromPlayerId),
          card: exchange.returnCard,
        }] : []),
      ],
      difficulty: this.difficulty,
    };
  }

  private endRound() {
    if (!this.state) return;
    this.aiStrategyMemory.clear();

    if (this.turnTimer) clearTimeout(this.turnTimer);
    this.turnTimer = null;
    const unranked = this.players.filter(p => !this.rankings.some(r => r.playerId === p.id));
    for (const player of unranked) {
      this.rankings.push({ playerId: player.id, rank: MAX_PLAYERS });
    }

    const winner = this.rankings.find(r => r.rank === 1)!;
    const winnerTeam = getTeam(this.players.findIndex(p => p.id === winner.playerId));
    const partner = this.players.find((p, i) =>
      getTeam(i) === winnerTeam && p.id !== winner.playerId
    )!;
    const partnerRank = this.rankings.find(r => r.playerId === partner.id)!.rank;
    const delta = getLevelDelta(partnerRank);

    const result: RoundResult = {
      replay: [...this.roundReplay],
      rankings: this.rankings,
      winnerTeam,
      loserTeam: winnerTeam === 0 ? 1 : 0,
      winnerLevelDelta: delta,
    };

    const passedAce = this.teamLevels[winnerTeam] === Rank.Ace
      && this.currentLevel === Rank.Ace && this.leadingTeam === winnerTeam && partnerRank === 2;
    this.teamLevels[winnerTeam] = Math.min(Rank.Ace, this.teamLevels[winnerTeam] + delta) as Rank;
    this.leadingTeam = winnerTeam as 0 | 1;
    this.currentLevel = this.teamLevels[winnerTeam];
    this.state.currentLevel = this.currentLevel;

    this.state.phase = passedAce ? GamePhase.GameOver : GamePhase.RoundEnd;
    this.consecutiveDoubles[winnerTeam] = partnerRank === 2 ? this.consecutiveDoubles[winnerTeam] + 1 : 0;
    this.consecutiveDoubles[1 - winnerTeam] = 0;
    if (this.competition.tripleDoublePenalty && this.consecutiveDoubles[winnerTeam] === 3 && !passedAce) {
      this.teamLevels[winnerTeam] = Math.max(Rank.Two, this.teamLevels[winnerTeam] - 2);
      this.currentLevel = this.teamLevels[winnerTeam];
      this.state.currentLevel = this.currentLevel;
      result.levelPenalty = 2;
      this.consecutiveDoubles[winnerTeam] = 0;
    }
    const limitReached = (this.competition.maxRounds > 0 && this.roundNumber >= this.competition.maxRounds)
      || (this.competition.maxMinutes > 0 && Date.now() - this.matchStartedAt >= this.competition.maxMinutes * 60000);
    if (passedAce) {
      result.matchWinnerTeam = winnerTeam;
      result.endReason = 'A级双上通关';
    } else if (limitReached && this.teamLevels[0] !== this.teamLevels[1]) {
      result.matchWinnerTeam = this.teamLevels[0] > this.teamLevels[1] ? 0 : 1;
      result.endReason = '达到比赛限制，按级数决胜';
      this.state.phase = GamePhase.GameOver;
    } else if (limitReached) {
      result.endReason = '达到比赛限制，级数相同，下一副加赛';
    }
    this.broadcastEvent('round_end', result);
    this.state.roundResult = result;
    this.broadcastState();
    const ranks = this.players.map(p => result.rankings.find(r => r.playerId === p.id)?.rank ?? 4);
    for (const { seat, review } of this.roundAiDecisions) {
      if (!review || typeof seat !== 'number') continue;
      review.ranks = ranks;
      review.netLevels = (getTeam(seat) === winnerTeam ? 1 : -1)
        * (result.winnerLevelDelta - (result.levelPenalty ?? 0));
    }
    this.persistRoundOutcome(result, winnerTeam);
  }

  /**
   * Persist the finished round and each human player's attained level. Writes
   * are best-effort: a storage failure must never abort the game or the client
   * state broadcast that already happened. The stored user level is treated as
   * the highest level reached, so persistence never lowers an existing level.
   * Unit/e2e tests set OOWSP_DISABLE_PERSISTENCE=1 to avoid touching disk.
   */
  private persistRoundOutcome(result: RoundResult, winnerTeam: number) {
    if (process.env.OOWSP_DISABLE_PERSISTENCE === '1') { this.roundAiDecisions = []; return; }
    const humans = this.players.filter(player => !player.isAI && !player.id.startsWith('ai_')).length;
    const aiCount = this.players.length - humans;
    const composition = humans === 0 ? 'ai-only' : aiCount === 0 ? 'human-human' : 'human-ai';
    try {
      if (this.players.length === MAX_PLAYERS) {
        saveGameRecord({
          id: uuidv4(),
          roomId: this.id,
          playerIds: this.players.map(player => player.id),
          winnerTeam,
          finalLevel: this.currentLevel,
          rankingJson: JSON.stringify(result.rankings),
          roundNumber: this.roundNumber,
          aiDifficulty: this.difficulty,
          aiProvider: this.aiModelSelection.provider,
          aiModel: this.aiModelSelection.model,
          composition,
          seats: this.players.map((player, seatIndex) => ({
            id: player.id,
            name: player.name,
            isAI: player.isAI || player.id.startsWith('ai_'),
            seatIndex,
            level: player.level,
          })),
          startedAt: this.matchStartedAt || undefined,
          endedAt: Date.now(),
        });
      }
    } catch (error) {
      console.error('[record] failed to save game record', error);
    }
    try {
      appendAiDecisions(this.roundAiDecisions);
    } catch (error) {
      console.error('[record] failed to append AI decisions', error);
    }
    this.roundAiDecisions = [];
    this.players.forEach((player, seatIndex) => {
      if (player.isAI || player.id.startsWith('ai_')) return;
      try {
        const reached = this.teamLevels[getTeam(seatIndex)];
        const stored = findUserById(player.id)?.level;
        updateUserLevel(player.id, typeof stored === 'number' ? Math.max(stored, reached) : reached);
      } catch (error) {
        console.error('[record] failed to persist player level', player.id, error);
      }
    });
  }

  /** Record one compact AI decision line for offline analysis. Stores the
   * acting seat's decision-time hand size, the executed action and a compact
   * public context (lead vs response, the trick being answered, live public
   * card counts) — never hidden cards or the prompt. */
  private recordAiDecisionDetail(
    seatIndex: number, round: number, pattern: CardPattern | null,
    trace: AiDecisionTrace | undefined, handSize: number, elapsedMs: number,
    decisionContext?: { actionIndex: number; free: boolean; lastPattern: string | null; oppMin: number | null;
      partnerCount: number | null; nextCount: number | null; leadCount: number | null; level: number;
      handRanks: string; handWilds: number },
  ) {
    const action = pattern ? `${pattern.type}:${pattern.rank}:${pattern.cards.length}` : 'PASS';
    const adj = trace?.adjustmentTrace;
    const enabled = opponentPolicyFor(this.players, seatIndex) ? enabledOpponentTactics() ?? 'off' : undefined;
    const teammate = teammatePolicyFor(this.players, seatIndex);
    const correction = trace?.appliedRules?.at(-1);
    let review: TacticReview | undefined;
    if ((enabled || teammate?.length) && pattern && correction && Object.hasOwn(tacticReasons, correction.rule)) {
      const ctx = this.getAiDecisionContext(seatIndex);
      review = {
        tactic: tacticReasons[correction.rule as keyof typeof tacticReasons],
        reason: correction.rule, before: correction.from, after: action,
        hand: [...(this.hands.get(this.players[seatIndex].id) ?? [])], played: [...pattern.cards],
        counts: ctx.players.map(p => p.cardCount), leader: ctx.lastPlayPlayerIndex,
        streak: opponentControlStreak(ctx), nextLeads: [], wonLead: null,
      };
    }
    this.roundAiDecisions.push({
      opponentTactics: enabled, teammateTactics: teammate, review,
      ts: Date.now(),
      roomId: this.id,
      round,
      seat: seatIndex,
      difficulty: this.difficulty,
      decisionPath: trace?.decisionPath ?? 'analysis',
      model: trace?.model ?? null,
      action,
      legalOptions: trace?.legalOptions ?? null,
      // The model's original proposal when decisionPath=model, so a coach can
      // tell a bad model suggestion from a bad local override. Null on the
      // pure-local path.
      modelProposal: adj?.modelProposal ?? null,
      actionIndex: decisionContext?.actionIndex ?? null,
      // initialPick: after local analysis ranking, before strategy guards.
      // finalPick: what was actually played. afterGuards/afterTwoTricks show the
      // intermediate adjustments; appliedRules lists the guard rules that fired.
      initialPick: adj?.initial ?? adj?.afterGuards ?? action,
      afterGuards: adj?.afterGuards ?? action,
      afterTwoTricks: adj?.afterTwoTricks ?? adj?.afterGuards ?? action,
      finalPick: adj?.final ?? action,
      adjustedFromInitial: trace?.adjustedFromInitial ?? false,
      appliedRules: trace?.appliedRules?.map(note => note.rule) ?? [],
      // handSize is the decision-time count (snapshot taken before the play
      // mutates the hand). Public context: free = led the trick vs answering;
      // lastPattern = the trick being answered; oppMin / partnerCount /
      // nextCount = live public card counts for threat and cooperation reads.
      handSize,
      free: decisionContext?.free ?? null,
      lastPattern: decisionContext?.lastPattern ?? null,
      oppMin: decisionContext?.oppMin ?? null,
      partnerCount: decisionContext?.partnerCount ?? null,
      nextCount: decisionContext?.nextCount ?? null,
      leadCount: decisionContext?.leadCount ?? null,
      level: decisionContext?.level ?? null,
      // The acting AI's own hand at decision time (rank:count summary, plus
      // the count of heart-level wildcards) — public to the coach, private
      // to nobody: it is the engine's own hand.
      handRanks: decisionContext?.handRanks ?? null,
      handWilds: decisionContext?.handWilds ?? null,
      elapsedMs: Math.round(elapsedMs),
    });
  }

  startNextRound(requesterId: string): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.RoundEnd) {
      return { success: false, error: '当前不能开始下一局' };
    }
    if (!this.hasPlayer(requesterId)) {
      return { success: false, error: '只有牌局中的玩家可以开始下一局' };
    }
    this.startGame();
    return { success: true };
  }

  private async aiPlay(useModel = this.aiUseLLM) {
    if (!this.state) return;
    const generation = this.turnGeneration;
    const decisionStarted = performance.now();
    let decisionFailed = false;
    try {
      const expectedState = this.state;
      const expectedRound = this.roundNumber;
      let plan: AiStrategyPlan | undefined;
      let executed = false;
      let trace: AiDecisionTrace | undefined;
      const actionIndex = this.publicActionHistory.length;
      const playerIdx = this.state.currentPlayerIndex;
      const player = this.players[playerIdx];
      const hand = this.hands.get(player.id) || [];

      const isFreePlay = canFreePlay(this.state.lastPlay, this.state.passCount);
      const context = this.getAiDecisionContext(playerIdx);
      const opponentPolicy = opponentPolicyFor(this.players, playerIdx);
      // Smart rooms analyze every non-forced decision, including follow vs PASS.
      // Rooms may explicitly opt out for deterministic rule-based play.
      const pattern = await findSmartPlay(
            hand,
            this.state.lastPlay,
            isFreePlay,
            this.state.currentLevel,
            context,
            this.aiModelSelection,
            value => { plan = value; },
            value => { trace = value; },
            { useModel, opponentPolicy, tactic: opponentPolicy ? enabledOpponentTactics() : undefined,
              teammate: teammatePolicyFor(this.players, playerIdx),
              humanSeat: this.players.findIndex(seat => !seat.isAI), onLocalReady: (action, appliedRules) => {
              if (this.turnGeneration !== generation) return;
              this.preparedPlay = action;
              this.preparedTrace = { decisionPath: 'analysis', adjustedFromInitial: appliedRules.length > 0,
                legalOptions: [], appliedRules };
            } },
          );
      // Ignore a delayed model response if the round or active player changed.
      if (
        !this.state ||
        this.state !== expectedState ||
        this.turnGeneration !== generation ||
        this.state.phase !== GamePhase.Playing ||
        this.state.currentPlayerIndex !== playerIdx ||
        this.players[playerIdx]?.id !== player.id
      ) {
        return;
      }

      // Snapshot the hand size before playCards/handlePass mutate the live
      // hand reference: the log must carry the decision-time count, not the
      // post-play remainder. The rank summary serves the same purpose: the
      // coach cannot see the hand, so "should have played a cheaper card"
      // claims stay unverifiable without it.
      const handSizeAtDecision = hand.length;
      const rankCounts = new Map<number, number>();
      for (const card of hand) rankCounts.set(card.rank, (rankCounts.get(card.rank) || 0) + 1);
      const handRanks = [...rankCounts.entries()].sort((a, b) => a[0] - b[0])
        .map(([rank, count]) => `${rank === Rank.Jack ? 'J' : rank === Rank.Queen ? 'Q'
          : rank === Rank.King ? 'K' : rank === Rank.Ace ? 'A'
          : rank === Rank.SmallJoker ? 'SJ' : rank === Rank.BigJoker ? 'BJ' : rank}:${count}`)
        .join(',');
      const handWilds = hand.filter(card => card.rank === this.state!.currentLevel && card.suit === Suit.Heart).length;
      // Compact public context for the decision log: lead vs response, the
      // trick being answered, and the live public counts of the smallest
      // opponent threat, the partner and the next seat. Public info only.
      const liveOpponents = context.players.filter(p => p.relation === 'opponent' && p.finishRank === null);
      const partnerState = context.players.find(p => p.relation === 'partner');
      const nextState = context.players.find(p => p.seatIndex === (playerIdx + 1) % MAX_PLAYERS);
      const decisionContext = {
        // actionIndex: the round's public action sequence number at decision
        // time — lets the coach line a decision up with its game record and
        // with the other decisions of the same deal.
        actionIndex,
        free: isFreePlay,
        lastPattern: this.state.lastPlay
          ? `${this.state.lastPlay.type}:${this.state.lastPlay.rank}:${this.state.lastPlay.cards.length}`
          : null,
        oppMin: liveOpponents.length ? Math.min(...liveOpponents.map(p => p.cardCount)) : null,
        partnerCount: partnerState && partnerState.finishRank === null ? partnerState.cardCount : null,
        nextCount: nextState ? nextState.cardCount : null,
        // leadCount: the trick leader's live count (null on a free lead) —
        // judging bomb/contest spending needs the leader's proximity, not
        // just the smallest opponent count. level disambiguates level-card
        // plays (e.g. pair:3 is a level pair, stronger than aces).
        leadCount: this.state.lastPlayPlayerIndex >= 0
          ? context.players.find(p => p.seatIndex === this.state!.lastPlayPlayerIndex)?.cardCount ?? null
          : null,
        level: this.state.currentLevel,
        handRanks,
        handWilds,
      };

      // Record BEFORE executing: a settlement-triggering play flushes and
      // clears the decision buffer inside playCards (persistRoundOutcome), so
      // recording afterwards dropped the round's final decision — the exact
      // move most worth reviewing. The (exceptional) failure path pops the
      // buffered record so the log stays truthful.
      this.recordAiDecisionDetail(playerIdx, expectedRound, pattern, trace,
        handSizeAtDecision, performance.now() - decisionStarted, decisionContext);
      executed = pattern
        ? this.playCards(player.id, pattern.cards, { type: pattern.type, rank: pattern.rank }).success
        : this.handlePass(player.id).success;
      if (!executed) {
        this.roundAiDecisions.pop();
        throw new Error('Decision could not be applied to the current trick');
      }
      if (executed && trace) console.info('[AI decision]', JSON.stringify({
        room: this.id, round: expectedRound, seat: playerIdx, action: actionIndex + 1,
        ...trace, played: pattern ? `${pattern.type}:${pattern.rank}` : 'PASS',
      }));
      if (executed && plan && this.roundNumber === expectedRound && this.state?.phase === GamePhase.Playing) {
        this.aiStrategyMemory.set(player.id, {
          ...plan, afterAction: this.publicActionHistory.length,
          executed: pattern ? `${pattern.type}:${pattern.rank}:${pattern.cards.length}` : 'PASS',
        });
      }
    } catch (e) {
      decisionFailed = true;
      console.error('aiPlay error:', e);
      if (generation !== this.turnGeneration || this.state?.phase !== GamePhase.Playing) return;
      if (this.executePreparedPlay()) return;
      // Only reached if the shared evaluator itself failed before providing
      // a usable move. Preserve turn liveness with a legal emergency action.
      const player = this.players[this.state.currentPlayerIndex];
      const hand = this.hands.get(player.id);
      if (this.state.lastPlay) this.handlePass(player.id);
      else if (hand?.length) this.playCards(player.id, [hand[0]]);
    } finally {
      recordAiDecision(this.aiUseLLM, performance.now() - decisionStarted, decisionFailed);
    }
  }

  private handleTimeout() {
    if (!this.state || this.state.phase !== GamePhase.Playing) return;
    const player = this.players[this.state.currentPlayerIndex];
    if (!player) return;
    // A prepared action from the stalled decision wins: it was already validated
    // against the live state, so execute it instead of inventing a fallback.
    if (this.executePreparedPlay()) return;
    const expiredDeadline = this.state.actionDeadline;
    let result: { success: boolean; error?: string };
    if (!this.state.lastPlay) {
      const hand = this.hands.get(player.id) || [];
      // The watchdog must finish immediately and must not depend on strategy
      // enumeration or a generated declaration being accepted. Any single is
      // legal when leading, including the level's heart wildcard.
      const card = [...hand].sort((a, b) =>
        effectiveRank(a.rank, this.state!.currentLevel) - effectiveRank(b.rank, this.state!.currentLevel)
        || a.id - b.id
      )[0];
      if (!card) {
        console.error('[turn timeout] active player has no cards', { roomId: this.id, playerId: player.id });
        return;
      }
      result = this.playCards(player.id, [card]);
    } else {
      result = this.handlePass(player.id);
    }
    console[result.success ? 'info' : 'error']('[turn timeout]', {
      roomId: this.id, playerId: player.id, expiredDeadline,
      success: result.success, error: result.error,
      nextPlayerIndex: this.state.currentPlayerIndex,
    });
  }

  private executePreparedPlay(): boolean {
    if (!this.state || this.preparedPlay === undefined) return false;
    const player = this.players[this.state.currentPlayerIndex];
    const play = this.preparedPlay;
    const rule = this.preparedTrace?.appliedRules?.at(-1)?.rule;
    const log = rule && Object.hasOwn(tacticReasons, rule);
    if (log) {
      this.recordAiDecisionDetail(this.state.currentPlayerIndex, this.roundNumber, play, this.preparedTrace,
        this.hands.get(player.id)?.length ?? 0, PLAYER_ACTION_TIMEOUT);
      Object.assign(this.roundAiDecisions.at(-1)!, { actionIndex: this.publicActionHistory.length,
        level: this.state.currentLevel, decisionPath: 'watchdog', legalOptions: null });
    }
    const success = play ? this.playCards(player.id, play.cards, { type: play.type, rank: play.rank }).success
      : this.handlePass(player.id).success;
    if (!success && log) this.roundAiDecisions.pop();
    return success;
  }

  private updatePlayerCardCount() {
    if (!this.state) return;
    for (const p of this.state.players) {
      p.cardCount = this.hands.get(p.id)?.length || 0;
    }
  }

  broadcastState() {
    if (!this.state) return;
    this.state.spectators = this.getSpectatorList();
    this.state.teamLevels = [...this.teamLevels];
    this.state.leadingTeam = this.leadingTeam;
    const publicState = { ...this.state, players: this.state.players.map(player => ({
      ...player,
      cardCount: this.reportedCounts.has(player.id) || this.rankings.some(rank => rank.playerId === player.id)
        ? (this.hands.get(player.id)?.length || 0) : -1,
      reportedCardCount: this.reportedCounts.get(player.id),
    })) };
    this.emitToAll('game_state', publicState);
    this.emitSpectatorHands();
  }

  private broadcastEvent(event: string, data: any) {
    this.emitToAll(event, data);
  }

  private emitToAll(event: string, data: any) {
    for (const p of this.players) {
      if (!p.isAI && p.socket) {
        try { p.socket.emit(event, data); } catch (e) {}
      }
    }
    for (const spectator of this.spectators.values()) {
      if (spectator.socket) {
        try { spectator.socket.emit(event, data); } catch (e) {}
      }
    }
  }

  private emitHands() {
    for (const p of this.players) {
      if (!p.isAI) {
        this.emitHandToPlayer(p.id);
      }
    }
  }

  private emitSpectatorHands() {
    if (this.spectators.size === 0) return;
    const hands: SpectatorHands = {};
    for (const player of this.players) {
      hands[player.id] = this.getHand(player.id);
    }
    for (const spectator of this.spectators.values()) {
      if (!spectator.socket) continue;
      try { spectator.socket.emit('spectator_hands', hands); } catch (e) {}
    }
  }

  private emitHandToPlayer(playerId: string) {
    const player = this.players.find(p => p.id === playerId);
    if (!player || player.isAI || !player.socket) return;
    try {
      player.socket.emit('your_cards', this.getHand(playerId));
    } catch (e) {}
  }

  toRoomInfo() {
    return {
      id: this.id,
      name: this.name,
      ownerId: this.ownerId,
      roomCode: this.id.slice(0, 8).toUpperCase(),
      phase: this.state?.phase || GamePhase.Waiting,
      spectatorCount: this.spectators.size,
      playerCount: this.players.filter(p => !p.isAI).length,
      maxPlayers: MAX_PLAYERS,
      level: this.currentLevel,
      hasPassword: !!this.password,
      aiCount: this.players.filter(p => p.isAI).length,
      aiProvider: this.aiModelSelection.provider,
      aiModel: this.aiModelSelection.model,
      aiDifficulty: this.difficulty,
      playerIds: this.players.filter(p => !p.isAI).map(p => p.id),
    };
  }

  private getSpectatorList(): SpectatorInfo[] {
    return Array.from(this.spectators.values(), spectator => ({
      id: spectator.id,
      name: spectator.name,
    }));
  }
}
