/**
 * 德州扑克牌型评估。
 * category：0 高牌 … 8 同花顺；values 为同类型牌型的降序比较键。
 */

import { assertUniqueCards, rankName, rankOf, suitOf, cardText } from './cards.js';

export const CATEGORY_NAMES = Object.freeze([
  '高牌',
  '一对',
  '两对',
  '三条',
  '顺子',
  '同花',
  '葫芦',
  '四条',
  '同花顺',
]);

export const CATEGORY_NAMES_EN = Object.freeze([
  'High Card',
  'One Pair',
  'Two Pair',
  'Three of a Kind',
  'Straight',
  'Flush',
  'Full House',
  'Four of a Kind',
  'Straight Flush',
]);

function straightHigh(ranksDesc) {
  const unique = [...new Set(ranksDesc)].sort((a, b) => b - a);
  if (unique.length !== 5) return 0;
  if (unique[0] - unique[4] === 4) return unique[0];
  // A-2-3-4-5，A 作为 1，顺子高张为 5。
  if (unique[0] === 14 && unique[1] === 5 && unique[2] === 4 && unique[3] === 3 && unique[4] === 2) {
    return 5;
  }
  return 0;
}

/** 评估恰好五张牌。 */
export function evaluate5(cards) {
  if (!Array.isArray(cards) || cards.length !== 5) {
    throw new Error('evaluate5 需要恰好 5 张牌');
  }
  assertUniqueCards(cards);

  const ranks = cards.map(rankOf).sort((a, b) => b - a);
  const suits = cards.map((card) => suitOf(card).code);
  const isFlush = suits.every((suit) => suit === suits[0]);
  const high = straightHigh(ranks);

  const counts = new Map();
  for (const rank of ranks) counts.set(rank, (counts.get(rank) || 0) + 1);
  const groups = [...counts.entries()]
    .map(([rank, count]) => ({ rank, count }))
    .sort((a, b) => b.count - a.count || b.rank - a.rank);

  let category;
  let values;

  if (isFlush && high) {
    category = 8;
    values = [high];
  } else if (groups[0].count === 4) {
    category = 7;
    values = [groups[0].rank, groups[1].rank];
  } else if (groups[0].count === 3 && groups[1]?.count === 2) {
    category = 6;
    values = [groups[0].rank, groups[1].rank];
  } else if (isFlush) {
    category = 5;
    values = ranks;
  } else if (high) {
    category = 4;
    values = [high];
  } else if (groups[0].count === 3) {
    category = 3;
    values = [groups[0].rank, ...groups.slice(1).map((g) => g.rank).sort((a, b) => b - a)];
  } else if (groups[0].count === 2 && groups[1]?.count === 2) {
    category = 2;
    const pairs = [groups[0].rank, groups[1].rank].sort((a, b) => b - a);
    const kicker = groups.find((g) => g.count === 1).rank;
    values = [...pairs, kicker];
  } else if (groups[0].count === 2) {
    category = 1;
    values = [groups[0].rank, ...groups.slice(1).map((g) => g.rank).sort((a, b) => b - a)];
  } else {
    category = 0;
    values = ranks;
  }

  const evaluated = {
    category,
    values,
    cards: sortHandCards(cards),
  };
  evaluated.name = describeHand(evaluated);
  return evaluated;
}

/** 按点数从大到小排列展示牌；A-2-3-4-5 顺子仍按该顺序展示。 */
export function sortHandCards(cards) {
  return [...cards].sort((a, b) => rankOf(b) - rankOf(a));
}

export function compareEvaluated(a, b) {
  if (a.category !== b.category) return a.category - b.category;
  const length = Math.max(a.values.length, b.values.length);
  for (let i = 0; i < length; i += 1) {
    const av = a.values[i] ?? 0;
    const bv = b.values[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

/** 比较两组牌（5 到 7 张），返回 1 / 0 / -1。 */
export function compareHands(cardsA, cardsB) {
  return Math.sign(compareEvaluated(bestHand(cardsA), bestHand(cardsB)));
}

/**
 * 从 5–7 张牌中选出最优五张。
 * 组合数最大仅 21，直接枚举足够快，且逻辑清晰。
 */
export function bestHand(cards) {
  if (!Array.isArray(cards)) throw new Error('bestHand 需要牌数组');
  assertUniqueCards(cards);
  if (cards.length < 5 || cards.length > 7) {
    throw new Error(`bestHand 需要 5–7 张牌，收到 ${cards.length} 张`);
  }
  if (cards.length === 5) return evaluate5(cards);

  let best = null;
  const n = cards.length;
  for (let a = 0; a < n - 4; a += 1) {
    for (let b = a + 1; b < n - 3; b += 1) {
      for (let c = b + 1; c < n - 2; c += 1) {
        for (let d = c + 1; d < n - 1; d += 1) {
          for (let e = d + 1; e < n; e += 1) {
            const hand = evaluate5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (!best || compareEvaluated(hand, best) > 0) best = hand;
          }
        }
      }
    }
  }
  return best;
}

export function describeHand(hand) {
  const v = hand.values;
  switch (hand.category) {
    case 8: {
      if (v[0] === 14) return '皇家同花顺';
      return `同花顺，${rankName(v[0])} 高`;
    }
    case 7:
      return `四条 ${rankName(v[0])}`;
    case 6:
      return `葫芦，${rankName(v[0])} 带 ${rankName(v[1])}`;
    case 5:
      return `同花，${rankName(v[0])} 高`;
    case 4:
      return `顺子，${rankName(v[0])} 高`;
    case 3:
      return `三条 ${rankName(v[0])}`;
    case 2:
      return `两对，${rankName(v[0])} 与 ${rankName(v[1])}`;
    case 1:
      return `一对 ${rankName(v[0])}`;
    default:
      return `高牌，${rankName(v[0])} 高`;
  }
}

/** 用于测试和结果分组：牌型完全相同时键相同。 */
export function handKey(hand) {
  return `${hand.category}:${hand.values.join(',')}`;
}

export function winningCardsText(hand) {
  return hand.cards.map(cardText).join(' ');
}

/** 给 UI 摊牌展示的完整信息。 */
export function handSummary(hand) {
  return {
    category: hand.category,
    categoryName: CATEGORY_NAMES[hand.category],
    name: hand.name,
    values: [...hand.values],
    cards: [...hand.cards],
    key: handKey(hand),
  };
}
