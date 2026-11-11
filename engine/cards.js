/**
 * 扑克牌与牌堆工具。
 * 牌面使用紧凑编码，例如 "As" 表示黑桃 A，"Td" 表示方块 10。
 */

export const SUITS = Object.freeze([
  { code: 's', symbol: '♠', name: '黑桃', color: 'black' },
  { code: 'h', symbol: '♥', name: '红桃', color: 'red' },
  { code: 'd', symbol: '♦', name: '方块', color: 'red' },
  { code: 'c', symbol: '♣', name: '梅花', color: 'black' },
]);

export const RANKS = Object.freeze([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

const RANK_CHAR = Object.freeze({
  2: '2',
  3: '3',
  4: '4',
  5: '5',
  6: '6',
  7: '7',
  8: '8',
  9: '9',
  10: 'T',
  11: 'J',
  12: 'Q',
  13: 'K',
  14: 'A',
});

const CHAR_RANK = Object.freeze(
  Object.fromEntries(Object.entries(RANK_CHAR).map(([rank, char]) => [char, Number(rank)])),
);

/** 中文点数名。 */
export function rankName(rank) {
  if (rank === 14) return 'A';
  if (rank === 13) return 'K';
  if (rank === 12) return 'Q';
  if (rank === 11) return 'J';
  return String(rank);
}

/** 点数完整中文名，用于日志。 */
export function rankNameLong(rank) {
  if (rank === 14) return 'A';
  if (rank === 13) return 'K';
  if (rank === 12) return 'Q';
  if (rank === 11) return 'J';
  return String(rank);
}

export function suitOf(card) {
  return SUITS.find((suit) => suit.code === card[1]);
}

export function rankOf(card) {
  return CHAR_RANK[card[0]];
}

export function cardText(card) {
  const suit = suitOf(card);
  return `${rankName(rankOf(card))}${suit.symbol}`;
}

export function cardsText(cards) {
  return cards.map(cardText).join(' ');
}

/** 生成一副没有重复的 52 张牌。 */
export function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push(`${RANK_CHAR[rank]}${suit.code}`);
    }
  }
  return deck;
}

/** 可复现实验使用的随机数生成器。 */
export function createRng(seed = 0x9e3779b9) {
  let state = seed >>> 0;
  return function rng() {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function defaultRandom() {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const buffer = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buffer);
    return buffer[0] / 4294967296;
  }
  return Math.random();
}

/** 原地 Fisher-Yates 洗牌，返回同一数组。 */
export function shuffle(deck, rng = defaultRandom) {
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export function buildShuffledDeck(rng = defaultRandom) {
  return shuffle(createDeck(), rng);
}

export const ALL_CARDS = Object.freeze(createDeck());

export function assertCard(card) {
  if (typeof card !== 'string' || !/^[2-9TJQKA][shdc]$/.test(card)) {
    throw new Error(`无效牌面：${String(card)}`);
  }
  return card;
}

export function assertUniqueCards(cards) {
  const seen = new Set();
  for (const card of cards) {
    assertCard(card);
    if (seen.has(card)) throw new Error(`存在重复牌：${card}`);
    seen.add(card);
  }
  return cards;
}
