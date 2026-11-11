/**
 * 电脑对手：基于蒙特卡洛胜率的有限注策略。
 *
 * 它不是查表式“占位 AI”：
 * - 每次行动根据当前底牌、公共牌和仍在牌局中的对手数量实时模拟胜率；
 * - 结合底池赔率、相对公平份额、位置与少量随机扰动决定弃牌/跟注/加注；
 * - 所有选择都从引擎给出的合法动作边界内产生，绝不会生成非法动作。
 */

import { ALL_CARDS } from './cards.js';
import { bestHand, compareEvaluated } from './evaluator.js';

function shuffledSample(source, count, rng) {
  const pool = [...source];
  const picked = [];
  const n = Math.min(count, pool.length);
  for (let i = 0; i < n; i += 1) {
    const j = i + Math.floor(rng() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
    picked.push(pool[i]);
  }
  return picked;
}

/**
 * 估算英雄玩家在摊牌时的胜率份额（平局按人数均分）。
 */
export function estimateEquity(game, seat, rng = Math.random, iterations = null) {
  const hand = game.hand;
  const hero = game.players[seat];
  if (!hand || !hero || hero.folded) return 0;

  const opponents = game.players.filter(
    (p) => p.inHand && !p.folded && p.seat !== seat,
  );
  if (opponents.length === 0) return 1;

  const known = new Set([...hero.hole, ...hand.community]);
  const unknown = ALL_CARDS.filter((card) => !known.has(card));
  const boardNeeded = Math.max(0, 5 - hand.community.length);
  const cardsNeeded = opponents.length * 2 + boardNeeded;
  if (cardsNeeded > unknown.length) return 0;

  const defaultIterations =
    opponents.length >= 6 ? 55 : opponents.length >= 3 ? 90 : 150;
  const runs = Math.max(24, iterations || defaultIterations);
  let equity = 0;

  for (let run = 0; run < runs; run += 1) {
    const sample = shuffledSample(unknown, cardsNeeded, rng);
    let cursor = 0;
    const board = [...hand.community];
    for (let i = 0; i < boardNeeded; i += 1) board.push(sample[cursor++]);
    const heroHand = bestHand([...hero.hole, ...board]);
    const opponentHands = [];
    for (let i = 0; i < opponents.length; i += 1) {
      const opponentCards = [sample[cursor++], sample[cursor++]];
      opponentHands.push(bestHand([...opponentCards, ...board]));
    }

    let best = heroHand;
    for (const opponentHand of opponentHands) {
      if (compareEvaluated(opponentHand, best) > 0) best = opponentHand;
    }
    if (compareEvaluated(best, heroHand) === 0) {
      const tiedPlayers =
        1 + opponentHands.filter((opponentHand) => compareEvaluated(opponentHand, heroHand) === 0).length;
      equity += 1 / tiedPlayers;
    }
  }

  return equity / runs;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function chooseTargetRaise({ legal, game, factor, rng }) {
  if (!legal.raise) return null;
  const { min, max } = legal.raise;
  const potAfterCall = game.pot + legal.toCall;
  const desiredIncrement = Math.max(
    game.hand.minRaise,
    Math.round(potAfterCall * factor * (0.85 + rng() * 0.3)),
  );
  let target = legal.currentBet + desiredIncrement;
  target = clamp(target, min, max);
  if (target >= max * 0.94) return max;
  // 保持整数，并略微向“好看”的筹码单位靠拢。
  if (target > 1000) target = Math.round(target / 50) * 50;
  else if (target > 100) target = Math.round(target / 10) * 10;
  return clamp(target, min, max);
}

/**
 * 根据当前局面选择动作。返回 { action, amount?, ...调试信息 }。
 * 保证返回值一定能通过 PokerGame.act 的校验。
 */
export function chooseAiAction(game, seat = game.hand?.actorSeat, options = {}) {
  const rng = options.rng || Math.random;
  const legal = game.getLegalActions(seat);
  if (!legal) throw new Error('电脑玩家当前不可行动');

  const opponents = game.players.filter((p) => p.inHand && !p.folded && p.seat !== seat);
  const liveCount = opponents.length + 1;
  const fairShare = 1 / liveCount;
  const equity = estimateEquity(game, seat, rng, options.iterations);
  const noise = (rng() - 0.5) * (options.noise ?? 0.045);
  const adjusted = clamp(equity + noise, 0, 1);
  const strength = adjusted / fairShare;
  const potOdds =
    legal.toCall > 0 ? legal.toCall / Math.max(1, game.pot + legal.toCall) : 0;
  const street = game.hand.street;
  const preflop = street === 'preflop';
  const pressure = legal.toCall / Math.max(1, game.players[seat].stack + legal.toCall);
  const meta = {
    equity,
    adjusted,
    strength,
    potOdds,
    liveCount,
    fairShare,
    pressure,
  };

  const canRaise = Boolean(legal.raise || (legal.allin?.isRaise && legal.canRaise));
  const raiseFactor = clamp(0.35 + strength * 0.18 + rng() * 0.12, 0.35, 0.95);

  const doRaise = (factor = raiseFactor) => {
    if (!canRaise) {
      if (legal.call) return { action: 'call', ...meta };
      if (legal.check) return { action: 'check', ...meta };
      return { action: 'fold', ...meta };
    }
    if (legal.raise) {
      const amount = chooseTargetRaise({ legal, game, factor, rng });
      if (amount !== null) return { action: 'raise', amount, ...meta };
    }
    if (legal.allin?.isRaise) return { action: 'allin', ...meta };
    if (legal.call) return { action: 'call', ...meta };
    if (legal.check) return { action: 'check', ...meta };
    return { action: 'fold', ...meta };
  };

  const doCallOrCheck = () => {
    if (legal.call) return { action: 'call', ...meta };
    if (legal.check) return { action: 'check', ...meta };
    return { action: 'fold', ...meta };
  };

  // 被短码全下压迫时，避免用边缘牌跟掉全部筹码。
  if (legal.call?.allIn && legal.toCall > 0) {
    const required = legal.callAmount / Math.max(1, legal.callAmount + game.pot);
    if (adjusted < Math.max(0.42, required + 0.03) && legal.toCall > 0) {
      return { action: 'fold', ...meta };
    }
  }

  // 翻牌前：用相对公平份额判断起手牌强度，避免多人桌只按绝对胜率弃牌。
  if (preflop) {
    const openThreshold = 1.32 + Math.max(0, liveCount - 2) * 0.055;
    if (legal.toCall === 0) {
      if (strength > openThreshold + 0.55 && canRaise) return doRaise(0.9);
      if (strength > openThreshold && canRaise) return doRaise(0.55);
      return { action: 'check', ...meta };
    }
    if (strength > 2.05 && canRaise && rng() < 0.9) return doRaise(0.85);
    if (strength > 1.42 && canRaise && rng() < 0.62) return doRaise(0.48);
    if (adjusted > potOdds + 0.015 || (legal.toCall <= game.config.bigBlind && adjusted > 0.2)) {
      return doCallOrCheck();
    }
    return { action: 'fold', ...meta };
  }

  // 翻牌后：强牌主动造池，中等牌控制底池，弱牌按赔率弃牌。
  if (legal.toCall === 0) {
    if (strength > 2.15 && canRaise && rng() < 0.92) return doRaise(0.9);
    if (adjusted > 0.64 && canRaise && rng() < 0.78) return doRaise(0.62);
    if (adjusted > 0.5 && strength > 1.15 && canRaise && rng() < 0.38) {
      return doRaise(0.38);
    }
    if (canRaise && rng() < 0.055 + (liveCount === 2 ? 0.035 : 0)) {
      return doRaise(0.32); // 偶尔诈唬
    }
    return { action: 'check', ...meta };
  }

  if (adjusted < potOdds - 0.035) {
    if (legal.callAmount <= Math.max(1, game.config.bigBlind / 2) && adjusted > 0.18) {
      return doCallOrCheck();
    }
    return { action: 'fold', ...meta };
  }

  const valueEdge = adjusted - potOdds;
  if (
    canRaise &&
    (strength > 2.25 || (valueEdge > 0.23 && adjusted > 0.58)) &&
    game.hand.raiseCount < 5 &&
    rng() < 0.72
  ) {
    return doRaise(valueEdge > 0.32 ? 0.82 : 0.55);
  }

  return doCallOrCheck();
}
