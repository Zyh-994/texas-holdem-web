/**
 * 无限注德州扑克规则引擎。
 *
 * 设计原则：
 * - 所有筹码都使用整数；引擎是唯一可信状态源。
 * - 每个动作都先由 getLegalActions() 计算合法边界，再校验执行。
 * - 一手牌内筹码只会从 stack 转移到 totalCommitted，结算时再从底池回到 stack。
 * - 边池按“投入层级”构造，支持多人全下、弃牌死钱、平局与余数筹码。
 */

import { buildShuffledDeck, defaultRandom, rankName, cardsText } from './cards.js';
import { bestHand, compareEvaluated, handSummary, CATEGORY_NAMES } from './evaluator.js';

export const STREET_LABELS = Object.freeze({
  preflop: '翻牌前',
  flop: '翻牌',
  turn: '转牌',
  river: '河牌',
  showdown: '摊牌',
});

export const ACTION_LABELS = Object.freeze({
  fold: '弃牌',
  check: '过牌',
  call: '跟注',
  bet: '下注',
  raise: '加注',
  allin: '全下',
  smallBlind: '小盲',
  bigBlind: '大盲',
});

export class GameError extends Error {
  constructor(message, code = 'INVALID_ACTION') {
    super(message);
    this.name = 'GameError';
    this.code = code;
  }
}

export function formatChips(value) {
  return Number(value).toLocaleString('zh-CN');
}

function assertInteger(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new GameError(`${name}必须是 ${min}–${max} 之间的整数`, 'INVALID_CONFIG');
  }
  return value;
}

/**
 * 从庄家左手边开始，返回所有座位的顺时针顺序。
 * 余数筹码按此顺序分配，符合标准规则。
 */
export function seatOrderAfter(seat, playerCount) {
  const order = [];
  for (let i = 1; i <= playerCount; i += 1) order.push((seat + i) % playerCount);
  return order;
}

/**
 * 构造主池与边池。
 * 每个投入层级由所有投入达到该层级的玩家共同组成，已弃牌玩家的筹码是死钱。
 */
export function buildPots(players) {
  const contributors = players.filter((p) => p.inHand && p.totalCommitted > 0);
  const levels = [...new Set(contributors.map((p) => p.totalCommitted))].sort((a, b) => a - b);
  const pots = [];
  let previous = 0;
  let orphan = 0;

  for (const level of levels) {
    const atLevel = contributors.filter((p) => p.totalCommitted >= level);
    const amount = (level - previous) * atLevel.length;
    const eligible = atLevel.filter((p) => !p.folded);
    if (amount > 0) {
      if (eligible.length > 0) {
        pots.push({
          amount,
          level,
          eligibleSeats: eligible.map((p) => p.seat).sort((a, b) => a - b),
        });
      } else {
        // 正常游戏中不会出现；保留给极端弃牌序列，最终并入最后一个可争夺底池。
        orphan += amount;
      }
    }
    previous = level;
  }

  if (orphan > 0 && pots.length > 0) {
    pots[pots.length - 1].amount += orphan;
  }

  return pots.map((pot, index) => ({
    ...pot,
    index,
    name: index === 0 ? '主池' : `边池 ${index}`,
  }));
}

export class PokerGame {
  /**
   * @param {object} options
   * @param {number} options.startingChips 每位玩家初始筹码
   * @param {number} options.smallBlind 小盲
   * @param {number} options.bigBlind 大盲
   * @param {Array<{name?:string,isHuman?:boolean,chips?:number}>} options.players 2–10 人
   * @param {number|null} options.buttonSeat 首局庄家座位；null 表示随机
   * @param {Function} options.rng 随机数函数
   */
  constructor(options = {}) {
    const startingChips = options.startingChips ?? 10000;
    const smallBlind = options.smallBlind ?? 50;
    const bigBlind = options.bigBlind ?? 100;
    assertInteger(startingChips, '初始筹码', { min: 1 });
    assertInteger(smallBlind, '小盲', { min: 1 });
    assertInteger(bigBlind, '大盲', { min: 1 });
    if (smallBlind > bigBlind) {
      throw new GameError('小盲不能大于大盲', 'INVALID_CONFIG');
    }

    const rawPlayers = options.players;
    if (!Array.isArray(rawPlayers) || rawPlayers.length < 2 || rawPlayers.length > 10) {
      throw new GameError('玩家人数必须为 2–10 人', 'INVALID_CONFIG');
    }

    const names = new Set();
    this.players = rawPlayers.map((raw, seat) => {
      const name = String(raw.name || `玩家 ${seat + 1}`).trim() || `玩家 ${seat + 1}`;
      if (names.has(name)) throw new GameError('玩家名称不能重复', 'INVALID_CONFIG');
      names.add(name);
      const chips = raw.chips ?? startingChips;
      assertInteger(chips, `${name} 的筹码`, { min: 0 });
      return {
        seat,
        name,
        isHuman: Boolean(raw.isHuman),
        stack: chips,
        inHand: false,
        hole: [],
        folded: false,
        allIn: false,
        bet: 0,
        totalCommitted: 0,
        acted: false,
        lastActionBet: 0,
        lastAction: null,
        showdown: null,
      };
    });

    if (this.players.every((p) => p.stack === 0)) {
      throw new GameError('至少需要一名有筹码的玩家', 'INVALID_CONFIG');
    }

    this.config = {
      startingChips,
      smallBlind,
      bigBlind,
      playerCount: this.players.length,
      humanCount: this.players.filter((p) => p.isHuman).length,
      aiCount: this.players.filter((p) => !p.isHuman).length,
    };
    this.rng = options.rng || defaultRandom;
    // 测试与复盘可以注入固定牌堆；默认使用密码学安全的随机源洗牌。
    this.deckFactory = options.deckFactory || (() => buildShuffledDeck(this.rng));
    this.buttonSeat = Number.isInteger(options.buttonSeat) ? options.buttonSeat : null;
    if (this.buttonSeat !== null && (this.buttonSeat < 0 || this.buttonSeat >= this.players.length)) {
      throw new GameError('庄家座位无效', 'INVALID_CONFIG');
    }
    this.handNumber = 0;
    this.hand = null;
    this.status = 'idle'; // idle | playing | handComplete | gameOver
    this.nextButtonSeat = null;
    this.matchResult = null;
    this.logs = [];
    this.logId = 0;
    this.version = 0;
    this.totalChips = this.players.reduce((sum, p) => sum + p.stack, 0);
    this.startedAt = new Date().toISOString();
    this._log('牌桌已就绪，等待开始第一局。', 'system');
  }

  get currentPlayer() {
    if (!this.hand || this.hand.actorSeat === null) return null;
    return this.players[this.hand.actorSeat] || null;
  }

  get pot() {
    if (!this.hand) return 0;
    return this.players
      .filter((p) => p.inHand)
      .reduce((sum, p) => sum + p.totalCommitted, 0);
  }

  get livePlayers() {
    return this.players.filter((p) => p.inHand && !p.folded);
  }

  _assertChipTotal() {
    // 手牌结算后，底池已加入玩家筹码，不能再重复计入。
    const potInFlight =
      this.hand && this.hand.status === 'betting' && this.status === 'playing' ? this.pot : 0;
    const total = this.players.reduce((sum, p) => sum + p.stack, 0) + potInFlight;
    if (total !== this.totalChips) {
      throw new Error(
        `筹码守恒失败：初始 ${this.totalChips}，当前 ${total}（手牌内底池 ${this.pot}）`,
      );
    }
  }

  _log(text, type = 'info', extra = {}) {
    const entry = {
      id: ++this.logId,
      handNumber: this.handNumber,
      street: this.hand?.street || null,
      type,
      text,
      at: new Date().toISOString(),
      ...extra,
    };
    this.logs.push(entry);
    if (this.logs.length > 500) this.logs.splice(0, this.logs.length - 500);
    return entry;
  }

  _seatName(seat) {
    return this.players[seat]?.name || `座位 ${seat + 1}`;
  }

  _nextOccupiedAfter(seat) {
    for (let i = 1; i <= this.players.length; i += 1) {
      const idx = (seat + i) % this.players.length;
      if (this.players[idx].stack > 0) return idx;
    }
    return null;
  }

  _eligibleSeats() {
    return this.players.filter((p) => p.stack > 0).map((p) => p.seat);
  }

  _resetHandPlayers() {
    for (const player of this.players) {
      player.inHand = false;
      player.hole = [];
      player.folded = false;
      player.allIn = false;
      player.bet = 0;
      player.totalCommitted = 0;
      player.acted = false;
      player.lastActionBet = 0;
      player.lastAction = null;
      player.showdown = null;
    }
  }

  startHand() {
    if (this.status === 'playing') {
      throw new GameError('当前牌局尚未结束', 'HAND_IN_PROGRESS');
    }
    if (this.status === 'gameOver') {
      throw new GameError('牌局已结束，请重新开局', 'GAME_OVER');
    }

    const eligibleSeats = this._eligibleSeats();
    if (eligibleSeats.length < 2) {
      this.status = 'gameOver';
      const survivor = eligibleSeats[0] ?? null;
      this.matchResult = {
        type: 'gameOver',
        championSeat: survivor,
        message: survivor === null ? '所有玩家均已出局' : `${this._seatName(survivor)} 成为最后赢家`,
      };
      this._log(this.matchResult.message, 'result');
      return this.getView();
    }

    this._resetHandPlayers();

    if (this.handNumber === 0) {
      if (this.buttonSeat === null || this.players[this.buttonSeat].stack <= 0) {
        const randomIndex = Math.floor(this.rng() * eligibleSeats.length);
        this.buttonSeat = eligibleSeats[Math.min(randomIndex, eligibleSeats.length - 1)];
      }
    } else {
      let next = this.nextButtonSeat;
      if (next === null || this.players[next].stack <= 0) {
        next = this._nextOccupiedAfter(this.buttonSeat);
      }
      if (next === null) throw new GameError('无法找到下一任庄家', 'NO_BUTTON');
      this.buttonSeat = next;
    }

    this.handNumber += 1;
    this.status = 'playing';
    this.nextButtonSeat = null;
    this.matchResult = null;

    const { smallBlind, bigBlind } = this.config;
    const inHandSeats = eligibleSeats;
    for (const seat of inHandSeats) {
      const p = this.players[seat];
      p.inHand = true;
      p.folded = false;
    }

    let sbSeat;
    let bbSeat;
    if (inHandSeats.length === 2) {
      sbSeat = this.buttonSeat;
      bbSeat = (this.buttonSeat + 1) % this.players.length;
      if (!this.players[bbSeat].inHand) {
        bbSeat = this._nextInHandAfter(sbSeat);
      }
    } else {
      sbSeat = this._nextInHandAfter(this.buttonSeat);
      bbSeat = this._nextInHandAfter(sbSeat);
    }

    const deck = this.deckFactory(this.handNumber);
    if (!Array.isArray(deck) || deck.length < 52) {
      throw new GameError('牌堆无效', 'INVALID_DECK');
    }
    this.hand = {
      number: this.handNumber,
      dealerSeat: this.buttonSeat,
      sbSeat,
      bbSeat,
      smallBlind,
      bigBlind,
      deck,
      burned: [],
      community: [],
      street: 'preflop',
      currentBet: bigBlind,
      minRaise: bigBlind,
      actorSeat: null,
      lastAggressorSeat: null,
      actionCount: 0,
      raiseCount: 0,
      status: 'betting',
      result: null,
      pots: [],
      startedAt: new Date().toISOString(),
      completedAt: null,
    };

    this._log(
      `第 ${this.handNumber} 局开始 · 庄家 ${this._seatName(this.buttonSeat)} · 小盲 ${formatChips(smallBlind)} · 大盲 ${formatChips(bigBlind)}`,
      'hand-start',
      { handNumber: this.handNumber },
    );
    this._log(`庄家按钮：${this._seatName(this.buttonSeat)}`, 'dealer');

    this._dealHoleCards(inHandSeats);
    this._log('底牌已发完，开始翻牌前下注。', 'deal');

    this._postBlind(this.players[sbSeat], smallBlind, 'smallBlind');
    this._postBlind(this.players[bbSeat], bigBlind, 'bigBlind');

    // 大小盲本身不构成“已行动”，大盲仍有选择权。
    for (const player of this.players) {
      if (player.inHand) {
        player.acted = false;
        player.lastActionBet = 0;
      }
    }
    this.hand.currentBet = bigBlind;
    this.hand.minRaise = bigBlind;

    this.version += 1;
    this._assertChipTotal();

    if (this._isRoundComplete()) {
      this._log('所有可行动玩家均已无有效下注，直接发完公共牌。', 'system');
      this._advanceAfterBetting();
    } else {
      this._setNextActorAfter(this.hand.bbSeat);
    }
    this.version += 1;
    return this.getView();
  }

  _nextInHandAfter(seat) {
    for (let i = 1; i <= this.players.length; i += 1) {
      const idx = (seat + i) % this.players.length;
      if (this.players[idx].inHand) return idx;
    }
    return null;
  }

  _dealHoleCards(seats) {
    // 从庄家左手第一位开始，一次一张，共两轮，符合标准发牌顺序。
    const order = seatOrderAfter(this.hand.dealerSeat, this.players.length).filter(
      (seat) => this.players[seat].inHand,
    );
    for (let round = 0; round < 2; round += 1) {
      for (const seat of order) {
        const card = this.hand.deck.pop();
        this.players[seat].hole.push(card);
      }
    }
  }

  _postBlind(player, amount, type) {
    if (!player || !player.inHand) return;
    const posted = Math.min(amount, player.stack);
    if (posted <= 0) return;
    player.stack -= posted;
    player.bet += posted;
    player.totalCommitted += posted;
    player.lastAction = type;
    if (player.stack === 0) player.allIn = true;
    const short = posted < amount ? `（筹码不足，全下 ${formatChips(posted)}）` : '';
    this._log(
      `${player.name} 下${type === 'smallBlind' ? '小盲' : '大盲'} ${formatChips(posted)}${short}`,
      'blind',
      { seat: player.seat, amount: posted, blind: type },
    );
  }

  _setNextActorAfter(seat) {
    const next = this._findNextActorAfter(seat);
    if (next === null) {
      this.hand.actorSeat = null;
      // 防御性收口：理论上只有轮次已完成才会走到这里。
      if (!this._isRoundComplete() && this.livePlayers.length > 1) {
        this._log('检测到无玩家可行动，自动进入下一阶段。', 'system');
        this._advanceAfterBetting();
      }
      return null;
    }
    this.hand.actorSeat = next;
    return next;
  }

  _findNextActorAfter(seat) {
    const { currentBet } = this.hand;
    for (let i = 1; i <= this.players.length; i += 1) {
      const idx = (seat + i) % this.players.length;
      const p = this.players[idx];
      if (!p.inHand || p.folded || p.allIn || p.stack <= 0) continue;
      if (!p.acted || p.bet < currentBet) return idx;
    }
    return null;
  }

  _isRoundComplete() {
    const live = this.livePlayers;
    if (live.length <= 1) return true;

    const withChips = live.filter((p) => !p.allIn && p.stack > 0);
    if (withChips.length === 0) return true;
    if (withChips.length === 1) {
      // 只剩一名有筹码的玩家时，无人能再回应下注；若没有待跟注额，直接发完公共牌。
      return withChips[0].bet >= this.hand.currentBet;
    }
    return withChips.every(
      (p) => p.acted && p.bet >= this.hand.currentBet,
    );
  }

  _commit(player, amount) {
    if (!Number.isSafeInteger(amount) || amount < 0) {
      throw new GameError('下注金额无效', 'INVALID_AMOUNT');
    }
    if (amount > player.stack) {
      throw new GameError('下注金额超过可用筹码', 'INSUFFICIENT_CHIPS');
    }
    player.stack -= amount;
    player.bet += amount;
    player.totalCommitted += amount;
    if (player.stack === 0) player.allIn = true;
  }

  _canPlayerRaise(player) {
    if (player.allIn || player.stack <= 0) return false;
    const maxTotal = player.bet + player.stack;
    if (maxTotal <= this.hand.currentBet) return false;
    if (!player.acted) return true;
    // 已行动玩家只有面对的累计加注达到一次完整加注时才重新获得加注权。
    return this.hand.currentBet - player.lastActionBet >= this.hand.minRaise;
  }

  _raiseBounds(player) {
    const currentBet = this.hand.currentBet;
    const maxTotal = player.bet + player.stack;
    const fullMin = currentBet === 0 ? this.config.bigBlind : currentBet + this.hand.minRaise;
    const canRaise = this._canPlayerRaise(player);
    const canFullRaise = canRaise && maxTotal >= fullMin;
    const shortAllIn = canRaise && maxTotal > currentBet && maxTotal < fullMin;
    return { currentBet, maxTotal, fullMin, canRaise, canFullRaise, shortAllIn };
  }

  /**
   * 返回当前玩家的合法动作；非当前玩家返回 null。
   * raise.amount 表示“加注到”的本轮总下注额，而非增量。
   */
  getLegalActions(seat = this.hand?.actorSeat) {
    if (!this.hand || this.hand.status !== 'betting' || seat === null || seat === undefined) {
      return null;
    }
    if (this.hand.actorSeat !== seat) return null;
    const player = this.players[seat];
    if (!player || !player.inHand || player.folded || player.allIn) return null;

    const currentBet = this.hand.currentBet;
    const toCall = Math.max(0, currentBet - player.bet);
    const maxTotal = player.bet + player.stack;
    const callAmount = Math.min(toCall, player.stack);
    const { fullMin, canRaise, canFullRaise, shortAllIn } = this._raiseBounds(player);

    const actions = {
      seat,
      toCall,
      callAmount,
      currentBet,
      minRaiseTo: canFullRaise ? fullMin : null,
      maxRaiseTo: maxTotal,
      canRaise,
      canFullRaise,
      shortAllIn,
      fold: { type: 'fold', label: '弃牌' },
      check: toCall === 0 ? { type: 'check', label: '过牌' } : null,
      call:
        toCall > 0
          ? {
              type: 'call',
              label: player.stack <= toCall ? `全下跟注 ${formatChips(callAmount)}` : `跟注 ${formatChips(callAmount)}`,
              amount: callAmount,
              allIn: player.stack <= toCall,
            }
          : null,
      raise: canFullRaise
        ? {
            type: 'raise',
            label: currentBet === 0 ? '下注' : '加注',
            min: fullMin,
            max: maxTotal,
          }
        : null,
      allin:
        player.stack > 0 && (maxTotal <= currentBet || canRaise)
          ? {
              type: 'allin',
              label:
                maxTotal <= currentBet
                  ? `全下跟注 ${formatChips(maxTotal)}`
                  : shortAllIn
                    ? `全下 ${formatChips(maxTotal)}（不足最小加注）`
                    : `全下 ${formatChips(maxTotal)}`,
              amount: maxTotal,
              isRaise: maxTotal > currentBet,
              isShortRaise: shortAllIn,
            }
          : null,
    };
    return actions;
  }

  act(seat, action, amount = null) {
    if (!this.hand || this.status !== 'playing' || this.hand.status !== 'betting') {
      throw new GameError('当前没有可行动的手牌', 'NO_ACTIVE_HAND');
    }
    if (this.hand.actorSeat !== seat) {
      throw new GameError(`还没轮到 ${this._seatName(seat)} 行动`, 'OUT_OF_TURN');
    }
    const player = this.players[seat];
    const legal = this.getLegalActions(seat);
    if (!legal) throw new GameError('该玩家当前不可行动', 'PLAYER_INACTIVE');

    switch (action) {
      case 'fold':
        this._doFold(player);
        break;
      case 'check':
        if (!legal.check) throw new GameError('当前不能过牌，需要跟注或弃牌', 'CANNOT_CHECK');
        this._doCheck(player);
        break;
      case 'call':
        if (!legal.call) throw new GameError('当前没有需要跟注的金额', 'CANNOT_CALL');
        this._doCall(player);
        break;
      case 'raise': {
        if (!legal.raise) {
          throw new GameError(
            legal.shortAllIn ? '筹码不足以完成最小加注，只能全下' : '当前不能加注',
            'CANNOT_RAISE',
          );
        }
        const target = this._validateTarget(amount, legal.raise);
        this._doRaise(player, target);
        break;
      }
      case 'allin':
        if (!legal.allin) throw new GameError('当前不能全下', 'CANNOT_ALLIN');
        this._doAllIn(player);
        break;
      default:
        throw new GameError(`未知动作：${String(action)}`, 'UNKNOWN_ACTION');
    }

    this.hand.actionCount += 1;
    this.version += 1;
    this._assertChipTotal();
    this._afterAction(player);
    this.version += 1;
    return this.getView();
  }

  _validateTarget(amount, bounds) {
    const target = Number(amount);
    if (!Number.isSafeInteger(target)) throw new GameError('加注金额必须是整数', 'INVALID_AMOUNT');
    if (target < bounds.min || target > bounds.max) {
      throw new GameError(
        `加注额必须在 ${formatChips(bounds.min)}–${formatChips(bounds.max)} 之间`,
        'INVALID_AMOUNT',
      );
    }
    return target;
  }

  _doFold(player) {
    player.folded = true;
    player.acted = true;
    player.lastAction = 'fold';
    this._log(`${player.name} 弃牌。`, 'fold', { seat: player.seat });
  }

  _doCheck(player) {
    player.acted = true;
    player.lastActionBet = player.bet;
    player.lastAction = 'check';
    this._log(`${player.name} 过牌。`, 'check', { seat: player.seat });
  }

  _doCall(player) {
    if (player.bet >= this.hand.currentBet) {
      throw new GameError('无需跟注', 'CANNOT_CALL');
    }
    const toCall = this.hand.currentBet - player.bet;
    const amount = Math.min(toCall, player.stack);
    const allIn = player.stack === amount;
    this._commit(player, amount);
    player.acted = true;
    player.lastActionBet = player.bet;
    player.lastAction = 'call';
    const text = allIn
      ? `${player.name} 筹码不足，全下跟注 ${formatChips(amount)}。`
      : `${player.name} 跟注 ${formatChips(amount)}。`;
    this._log(text, 'call', { seat: player.seat, amount, allIn });
  }

  _doAllIn(player) {
    const target = player.bet + player.stack;
    const wasBet = this.hand.currentBet === 0;
    if (target <= this.hand.currentBet) {
      this._doCall(player);
      return;
    }
    this._raiseTo(player, target, { allIn: true, openingBet: wasBet });
  }

  _doRaise(player, target) {
    const wasBet = this.hand.currentBet === 0;
    this._raiseTo(player, target, { allIn: target === player.bet + player.stack, openingBet: wasBet });
  }

  _raiseTo(player, target, { allIn = false } = {}) {
    const previousBet = this.hand.currentBet;
    const increment = target - previousBet;
    const isFullRaise = increment >= this.hand.minRaise;
    const wager = target - player.bet;
    if (wager <= 0) throw new GameError('下注金额必须高于当前下注', 'INVALID_AMOUNT');
    if (wager > player.stack) throw new GameError('筹码不足', 'INSUFFICIENT_CHIPS');

    this._commit(player, wager);
    this.hand.currentBet = target;
    if (isFullRaise) {
      this.hand.minRaise = increment;
      this.hand.raiseCount += 1;
    }
    this.hand.lastAggressorSeat = player.seat;
    player.acted = true;
    player.lastActionBet = player.bet;
    player.allIn = player.stack === 0;
    player.lastAction = allIn ? 'allin' : previousBet === 0 ? 'bet' : 'raise';

    // 只有完整加注才重新开放加注权并重置“已行动”标记。
    // 不足额全下只要求已行动玩家补跟，不允许其再次加注（除非累计加注达到完整加注额）。
    if (isFullRaise) {
      for (const other of this.players) {
        if (!other.inHand || other.folded || other.allIn || other.seat === player.seat) continue;
        if (other.bet < this.hand.currentBet) other.acted = false;
      }
    }

    const actionWord = previousBet === 0 ? '下注' : '加注到';
    const suffix = player.allIn ? '（全下）' : '';
    const shortNote = !isFullRaise && player.allIn ? '，不足最小加注' : '';
    this._log(
      `${player.name} ${actionWord} ${formatChips(player.bet)}${suffix}${shortNote}。`,
      player.allIn ? 'allin' : previousBet === 0 ? 'bet' : 'raise',
      { seat: player.seat, amount: player.bet, allIn: player.allIn, fullRaise: isFullRaise },
    );
  }

  _afterAction(player) {
    if (this.livePlayers.length <= 1) {
      this._finishUncontested();
      return;
    }
    if (this._isRoundComplete()) {
      this._advanceAfterBetting();
      return;
    }
    const next = this._setNextActorAfter(player.seat);
    if (next === null) {
      // 防御性收口，避免任何边界状态导致卡死。
      this._log('行动轮次意外结束，自动进入下一阶段。', 'system');
      this._advanceAfterBetting();
    }
  }

  _advanceAfterBetting() {
    if (this.livePlayers.length <= 1) {
      this._finishUncontested();
      return;
    }
    if (this.hand.street === 'river') {
      this._showdown();
      return;
    }
    this._beginNextStreet();
  }

  _beginNextStreet() {
    if (!this.hand || this.hand.status !== 'betting') return;
    if (this.hand.street === 'river') {
      this._showdown();
      return;
    }

    const nextStreet = {
      preflop: 'flop',
      flop: 'turn',
      turn: 'river',
    }[this.hand.street];

    this.hand.street = nextStreet;
    this.hand.currentBet = 0;
    this.hand.minRaise = this.config.bigBlind;
    this.hand.lastAggressorSeat = null;
    this.hand.actorSeat = null;

    for (const player of this.players) {
      if (!player.inHand) continue;
      player.bet = 0;
      player.acted = false;
      player.lastActionBet = 0;
    }

    this.hand.burned.push(this.hand.deck.pop());
    const count = nextStreet === 'flop' ? 3 : 1;
    for (let i = 0; i < count; i += 1) this.hand.community.push(this.hand.deck.pop());

    const label = STREET_LABELS[nextStreet];
    this._log(
      `${label}：${cardsText(this.hand.community)}`,
      'street',
      { community: [...this.hand.community], street: nextStreet },
    );

    this.version += 1;
    this._assertChipTotal();

    if (this._isRoundComplete()) {
      if (nextStreet === 'river') {
        this._showdown();
      } else {
        this._log('已无更多可行动玩家，继续发完公共牌。', 'system');
        this._beginNextStreet();
      }
      return;
    }

    this._setNextActorAfter(this.hand.dealerSeat);
  }

  _finishUncontested() {
    if (!this.hand || this.hand.status !== 'betting') return;
    const winners = this.livePlayers;
    if (winners.length !== 1) {
      throw new Error(`全部弃牌结算异常，剩余 ${winners.length} 名玩家`);
    }
    const winner = winners[0];
    const pot = this.pot;
    winner.stack += pot;
    this.hand.status = 'complete';
    this.hand.actorSeat = null;
    this.hand.completedAt = new Date().toISOString();
    this.hand.result = {
      type: 'fold',
      totalPot: pot,
      winners: [{ seat: winner.seat, name: winner.name, amount: pot }],
      pots: [{ name: '底池', amount: pot, eligibleSeats: [winner.seat] }],
      community: [...this.hand.community],
      message: `${winner.name} 赢得底池 ${formatChips(pot)}`,
    };
    this._log(
      `其余玩家均已弃牌，${winner.name} 赢得底池 ${formatChips(pot)}。`,
      'result',
      { seat: winner.seat, amount: pot },
    );
    this._completeHand();
  }

  _showdown() {
    if (!this.hand || this.hand.status !== 'betting') return;
    const live = this.livePlayers;
    this.hand.street = 'showdown';
    this.hand.actorSeat = null;

    for (const player of live) {
      player.showdown = bestHand([...player.hole, ...this.hand.community]);
    }

    this._log('进入摊牌。', 'street');
    for (const player of live) {
      this._log(
        `${player.name} 亮牌：${cardsText(player.hole)} · ${player.showdown.name}`,
        'showdown',
        { seat: player.seat, hole: [...player.hole], hand: handSummary(player.showdown) },
      );
    }

    const pots = buildPots(this.players);
    this.hand.pots = pots;
    for (const pot of pots) {
      pot.results = this._awardPot(pot, live);
    }

    const aggregated = new Map();
    for (const pot of pots) {
      for (const result of pot.results?.winners || []) {
        const current = aggregated.get(result.seat) || {
          seat: result.seat,
          name: this._seatName(result.seat),
          amount: 0,
          potWins: [],
        };
        current.amount += result.amount;
        current.potWins.push({ pot: pot.name, amount: result.amount });
        aggregated.set(result.seat, current);
      }
    }

    const totalPot = pots.reduce((sum, pot) => sum + pot.amount, 0);
    const winnerList = [...aggregated.values()].sort((a, b) => b.amount - a.amount);
    this.hand.status = 'complete';
    this.hand.completedAt = new Date().toISOString();
    this.hand.result = {
      type: 'showdown',
      totalPot,
      pots: pots.map((pot) => ({
        name: pot.name,
        amount: pot.amount,
        eligibleSeats: [...pot.eligibleSeats],
        winners: pot.results.winners.map((w) => ({ ...w })),
        oddChipSeats: [...pot.results.oddChipSeats],
      })),
      winners: winnerList,
      community: [...this.hand.community],
      showdown: live.map((p) => ({
        seat: p.seat,
        name: p.name,
        hole: [...p.hole],
        hand: handSummary(p.showdown),
      })),
      message:
        winnerList.length === 1
          ? `${winnerList[0].name} 赢得 ${formatChips(winnerList[0].amount)}`
          : `${winnerList.map((w) => w.name).join('、')} 分享底池`,
    };

    for (const winner of winnerList) {
      this._log(
        `${winner.name} 共赢得 ${formatChips(winner.amount)}${winner.potWins.map((w) => `（${w.pot} ${formatChips(w.amount)}）`).join('')}。`,
        'result',
        { seat: winner.seat, amount: winner.amount },
      );
    }
    this._completeHand();
  }

  _awardPot(pot, live) {
    const eligible = pot.eligibleSeats
      .map((seat) => live.find((p) => p.seat === seat))
      .filter(Boolean);
    if (eligible.length === 0) {
      return { winners: [], oddChipSeats: [] };
    }

    let best = null;
    for (const player of eligible) {
      if (!best || compareEvaluated(player.showdown, best) > 0) best = player.showdown;
    }
    const winners = eligible.filter((p) => compareEvaluated(p.showdown, best) === 0);
    const order = seatOrderAfter(this.hand.dealerSeat, this.players.length);
    winners.sort((a, b) => order.indexOf(a.seat) - order.indexOf(b.seat));

    const share = Math.floor(pot.amount / winners.length);
    let remainder = pot.amount - share * winners.length;
    const oddChipSeats = [];
    const results = winners.map((player) => {
      let amount = share;
      if (remainder > 0) {
        amount += 1;
        oddChipSeats.push(player.seat);
        remainder -= 1;
      }
      player.stack += amount;
      return {
        seat: player.seat,
        name: player.name,
        amount,
        handName: player.showdown.name,
        hand: handSummary(player.showdown),
      };
    });

    if (winners.length === 1) {
      this._log(
        `${pot.name} ${formatChips(pot.amount)}：${winners[0].name} 以 ${winners[0].showdown.name} 赢得 ${formatChips(results[0].amount)}。`,
        'pot',
        { pot: pot.name, amount: pot.amount, seat: winners[0].seat },
      );
    } else {
      const base = share;
      this._log(
        `${pot.name} ${formatChips(pot.amount)}：${winners.map((w) => w.name).join('、')} 平局，各得 ${formatChips(base)}${remainder >= 0 && oddChipSeats.length ? `，余数筹码按庄家左手顺序分给 ${oddChipSeats.map((s) => this._seatName(s)).join('、')}` : ''}。`,
        'pot',
        { pot: pot.name, amount: pot.amount, seats: winners.map((w) => w.seat) },
      );
    }
    return { winners: results, oddChipSeats };
  }

  _completeHand() {
    this.hand.actorSeat = null;
    const survivors = this.players.filter((p) => p.stack > 0);
    this._log(`第 ${this.handNumber} 局结束。`, 'hand-end');

    if (survivors.length >= 2) {
      let next = this._nextOccupiedAfter(this.hand.dealerSeat);
      if (next === null) next = survivors[0].seat;
      this.nextButtonSeat = next;
      this.status = 'handComplete';
      this.matchResult = null;
      this._assertChipTotal();
      this.version += 1;
      return;
    }

    this.status = 'gameOver';
    this.nextButtonSeat = null;
    const champion = survivors[0] || null;
    this.matchResult = {
      type: 'gameOver',
      championSeat: champion?.seat ?? null,
      message: champion ? `${champion.name} 成为最终赢家！` : '所有玩家均已出局。',
    };
    this._log(this.matchResult.message, 'result');
    this._assertChipTotal();
    this.version += 1;
  }

  _viewerForPerspective(perspectiveSeat) {
    if (Number.isInteger(perspectiveSeat)) return perspectiveSeat;
    const humans = this.players.filter((p) => p.isHuman);
    if (humans.length === 1) return humans[0].seat;
    if (this.hand?.actorSeat !== null && this.players[this.hand?.actorSeat]?.isHuman) {
      return this.hand.actorSeat;
    }
    return null;
  }

  /**
   * 面向界面的安全视图。非摊牌阶段仅返回当前视角玩家的底牌。
   * @param {number|null} perspectiveSeat 视角座位；不传时自动选择单人类玩家/当前人类行动者。
   */
  getView(perspectiveSeat = null) {
    const viewerSeat = this._viewerForPerspective(perspectiveSeat);
    const humanCount = this.players.filter((p) => p.isHuman).length;
    const hand = this.hand;
    const actorSeat = hand?.actorSeat ?? null;
    const showdownReveal = hand?.status === 'complete' && hand.result?.type === 'showdown';
    const legal = actorSeat !== null ? this.getLegalActions(actorSeat) : null;

    return {
      version: this.version,
      status: this.status,
      handNumber: this.handNumber,
      buttonSeat: this.buttonSeat,
      nextButtonSeat: this.nextButtonSeat,
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      startingChips: this.config.startingChips,
      totalChips: this.totalChips,
      viewerSeat,
      humanCount,
      aiCount: this.config.aiCount,
      hand: hand
        ? {
            number: hand.number,
            street: hand.street,
            streetLabel: STREET_LABELS[hand.street] || hand.street,
            dealerSeat: hand.dealerSeat,
            sbSeat: hand.sbSeat,
            bbSeat: hand.bbSeat,
            community: [...hand.community],
            pot:
              hand.status === 'betting'
                ? this.pot
                : hand.result?.totalPot ?? this.pot,
            currentBet: hand.currentBet,
            minRaise: hand.minRaise,
            actorSeat,
            actorName: actorSeat !== null ? this._seatName(actorSeat) : null,
            status: hand.status,
            result: hand.result
              ? {
                  ...hand.result,
                  pots: hand.result.pots?.map((pot) => ({
                    ...pot,
                    winners: pot.winners?.map((w) => ({ ...w })),
                  })),
                  winners: hand.result.winners?.map((w) => ({ ...w, potWins: [...(w.potWins || [])] })),
                  showdown: hand.result.showdown?.map((entry) => ({
                    ...entry,
                    hole: [...entry.hole],
                  })),
                }
              : null,
            legalActions: legal ? this._serializeLegal(legal) : null,
            isHumanTurn: actorSeat !== null && Boolean(this.players[actorSeat].isHuman),
            canStartNext: this.status === 'handComplete',
          }
        : null,
      players: this.players.map((p) => {
        const isViewer = viewerSeat === p.seat;
        const ownCardsVisible =
          p.isHuman &&
          isViewer &&
          (humanCount === 1 ? true : actorSeat === p.seat || showdownReveal);
        const holeVisible =
          (showdownReveal && p.inHand && !p.folded) || ownCardsVisible;
        const isActor = actorSeat === p.seat;
        const isDealer = hand ? hand.dealerSeat === p.seat : this.buttonSeat === p.seat;
        return {
          seat: p.seat,
          name: p.name,
          isHuman: p.isHuman,
          stack: p.stack,
          inHand: p.inHand,
          hole: holeVisible ? [...p.hole] : [],
          holeCount: p.inHand ? p.hole.length : 0,
          cardsVisible: holeVisible,
          folded: p.folded,
          allIn: p.allIn,
          bet: hand && p.inHand ? p.bet : 0,
          totalCommitted: hand && p.inHand ? p.totalCommitted : 0,
          acted: p.acted,
          isDealer,
          isSmallBlind: hand ? hand.sbSeat === p.seat : false,
          isBigBlind: hand ? hand.bbSeat === p.seat : false,
          isActor,
          lastAction: p.lastAction,
          lastActionLabel: p.lastAction ? ACTION_LABELS[p.lastAction] || p.lastAction : null,
          showdownHand:
            showdownReveal && p.showdown
              ? {
                  name: p.showdown.name,
                  categoryName: CATEGORY_NAMES[p.showdown.category],
                  cards: [...p.showdown.cards],
                }
              : null,
          eliminated:
            p.stack <= 0 &&
            (!p.inHand || this.status === 'handComplete' || this.status === 'gameOver'),
        };
      }),
      matchResult: this.matchResult,
      logs: this.logs.slice(-220).map((entry) => ({
        ...entry,
        ...(entry.hand ? { hand: handSummary(entry.hand) } : {}),
      })),
      canStartNext: this.status === 'handComplete',
      gameOver: this.status === 'gameOver',
      timer: null,
    };
  }

  _serializeLegal(legal) {
    return {
      seat: legal.seat,
      toCall: legal.toCall,
      callAmount: legal.callAmount,
      currentBet: legal.currentBet,
      minRaiseTo: legal.minRaiseTo,
      maxRaiseTo: legal.maxRaiseTo,
      canRaise: legal.canRaise,
      canFullRaise: legal.canFullRaise,
      shortAllIn: legal.shortAllIn,
      fold: legal.fold ? { ...legal.fold } : null,
      check: legal.check ? { ...legal.check } : null,
      call: legal.call ? { ...legal.call } : null,
      raise: legal.raise ? { ...legal.raise } : null,
      allin: legal.allin ? { ...legal.allin } : null,
    };
  }
}

export function createGameFromSetup(setup = {}) {
  const {
    humanCount = 1,
    aiCount = 5,
    startingChips = 10000,
    smallBlind = 50,
    bigBlind = 100,
    aiNames = ['阿尔法', '贝塔', '伽马', '德尔塔', '艾普西龙', '泽塔', '伊塔', '西塔', '约塔'],
    rng,
  } = setup;

  if (!Number.isSafeInteger(humanCount) || humanCount < 1) {
    throw new GameError('至少需要 1 名人类玩家', 'INVALID_CONFIG');
  }
  if (!Number.isSafeInteger(aiCount) || aiCount < 0) {
    throw new GameError('电脑对手数量无效', 'INVALID_CONFIG');
  }
  if (humanCount + aiCount < 2 || humanCount + aiCount > 10) {
    throw new GameError('玩家总数必须为 2–10 人', 'INVALID_CONFIG');
  }

  const players = [];
  for (let i = 0; i < humanCount; i += 1) {
    players.push({ name: `玩家 ${i + 1}`, isHuman: true });
  }
  for (let i = 0; i < aiCount; i += 1) {
    players.push({ name: aiNames[i % aiNames.length] || `电脑 ${i + 1}`, isHuman: false });
  }

  return new PokerGame({
    startingChips,
    smallBlind,
    bigBlind,
    players,
    rng,
  });
}
