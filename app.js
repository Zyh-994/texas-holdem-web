import {
  GameError,
  createGameFromSetup,
  formatChips,
} from './engine/game.js';
import { cardText, rankName, rankOf, suitOf } from './engine/cards.js';
import { chooseAiAction } from './engine/ai.js';

const DEFAULT_CONFIG = Object.freeze({
  humanCount: 1,
  aiCount: 5,
  startingChips: 10000,
  smallBlind: 50,
  bigBlind: 100,
});

const AI_NAMES = ['阿尔法', '贝塔', '伽马', '德尔塔', '艾普西隆', '泽塔', '伊塔', '西塔', '约塔'];
const CONFIG_KEY = 'holdem.table.config.v1';
const MAX_CHIPS = 100_000_000;
const FAST_AI = new URLSearchParams(window.location.search).has('fast');
const AI_THINK_MIN = FAST_AI ? 25 : 680;
const AI_THINK_RANGE = FAST_AI ? 55 : 760;

const state = {
  game: null,
  view: null,
  started: false,
  busy: false,
  raising: false,
  raiseAmount: null,
  aiTimer: null,
  aiToken: 0,
  setupOpen: false,
  setupMode: 'new',
  rulesOpen: false,
  modalPaused: false,
  config: loadConfig(),
  setupDraft: null,
  logPinned: true,
  programmaticLogScroll: false,
  lastHandNumber: 0,
  lastBoardSignature: '',
};

const dom = {
  app: document.getElementById('app'),
  topbarCenter: document.getElementById('topbar-center'),
  seats: document.getElementById('seats-layer'),
  potValue: document.getElementById('pot-value'),
  potSub: document.getElementById('pot-sub'),
  community: document.getElementById('community'),
  streetBadge: document.getElementById('street-badge'),
  boardNote: document.getElementById('board-note'),
  tableBanner: document.getElementById('table-banner'),
  actionDock: document.getElementById('action-dock'),
  logList: document.getElementById('log-list'),
  logHandCount: document.getElementById('log-hand-count'),
  logPanel: document.getElementById('log-panel'),
  modalRoot: document.getElementById('modal-root'),
  toastRoot: document.getElementById('toast-root'),
  screenReader: document.getElementById('screen-reader-status'),
  btnRules: document.getElementById('btn-rules'),
  btnSettings: document.getElementById('btn-settings'),
  btnLogMobile: document.getElementById('btn-log-mobile'),
  btnLogClose: document.getElementById('btn-log-close'),
  logBackdrop: document.getElementById('log-backdrop'),
  logFab: document.getElementById('log-fab'),
};

/* ---------- 基础工具 ---------- */

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isSafeInteger(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw);
    return {
      humanCount: Number(parsed.humanCount) || DEFAULT_CONFIG.humanCount,
      aiCount: Number(parsed.aiCount) || 0,
      startingChips: Number(parsed.startingChips) || DEFAULT_CONFIG.startingChips,
      smallBlind: Number(parsed.smallBlind) || DEFAULT_CONFIG.smallBlind,
      bigBlind: Number(parsed.bigBlind) || DEFAULT_CONFIG.bigBlind,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(config) {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch {
    /* 隐私模式下忽略持久化失败 */
  }
}

function setScreenReader(message) {
  dom.screenReader.textContent = message;
}

function toast(message, type = 'info') {
  while (dom.toastRoot.children.length >= 3) dom.toastRoot.firstElementChild.remove();
  const item = document.createElement('div');
  item.className = `toast${type === 'error' ? ' is-error' : type === 'success' ? ' is-success' : ''}`;
  item.setAttribute('role', type === 'error' ? 'alert' : 'status');
  item.textContent = message;
  dom.toastRoot.append(item);
  window.setTimeout(() => {
    item.classList.add('is-out');
    window.setTimeout(() => item.remove(), 200);
  }, 2800);
}

/* ---------- 牌面渲染 ---------- */

function cardHtml(card, { mini = false } = {}) {
  if (!card) return '';
  const suit = suitOf(card);
  const rank = rankName(rankOf(card));
  const red = suit.code === 'h' || suit.code === 'd';
  return `<div class="playing-card${red ? ' is-red' : ''}${mini ? ' card-mini' : ''}" aria-label="${suit.name}${rank}">
    <span class="card-corner">${rank}<span class="corner-suit">${suit.symbol}</span></span>
    <span class="card-center">${suit.symbol}</span>
    <span class="card-index">${rank}${suit.symbol}</span>
  </div>`;
}

function cardBackHtml({ mini = false } = {}) {
  return `<div class="playing-card card-back${mini ? ' card-mini' : ''}" aria-label="暗牌">
    <div class="card-back-inner"></div>
  </div>`;
}

function cardPlaceholderHtml() {
  return '<div class="playing-card card-placeholder" aria-hidden="true"></div>';
}

function holeCardsHtml(player, { mini = true } = {}) {
  if (!player.inHand || player.holeCount === 0) {
    return mini
      ? '<span class="seat-empty-cards"><i class="seat-empty-slot"></i><i class="seat-empty-slot"></i></span>'
      : '';
  }
  if (player.cardsVisible && player.hole.length === 2) {
    return player.hole.map((card) => cardHtml(card, { mini })).join('');
  }
  return cardBackHtml({ mini }) + cardBackHtml({ mini });
}

/* ---------- 布局 ---------- */

function seatPosition(index, count) {
  const angle = ((90 + (index * 360) / count) * Math.PI) / 180;
  const x = 50 + 37.5 * Math.cos(angle);
  const y = 50 + 36.5 * Math.sin(angle);
  return {
    x: clamp(x, 9, 91),
    y: clamp(y, 11, 89),
  };
}

/* ---------- 顶栏 ---------- */

function renderTopbar() {
  if (!state.view?.hand) {
    dom.topbarCenter.innerHTML = '<span class="topbar-chip">2–10 人 · 标准无限注</span>';
    return;
  }
  const hand = state.view.hand;
  const street = hand.status === 'complete' ? (hand.result?.type === 'showdown' ? '摊牌结算' : '本局结算') : hand.streetLabel;
  dom.topbarCenter.innerHTML = `
    <span class="topbar-chip">第 <strong>${hand.number}</strong> 局</span>
    <span class="topbar-chip">${escapeHtml(street)}</span>
    <span>盲注 ${formatChips(state.view.smallBlind)} / ${formatChips(state.view.bigBlind)}</span>
  `;
}

/* ---------- 牌桌 ---------- */

function renderTable() {
  const view = state.view;
  if (!view?.hand) {
    dom.seats.innerHTML = '';
    dom.potValue.textContent = '0';
    dom.potSub.textContent = '等待开局';
    dom.community.innerHTML = Array.from({ length: 5 }, cardPlaceholderHtml).join('');
    dom.streetBadge.textContent = '未开局';
    dom.boardNote.textContent = '配置玩家与盲注后开始';
    dom.tableBanner.classList.remove('is-visible');
    document.title = '德州牌桌 · 无限注德州扑克';
    return;
  }

  const hand = view.hand;
  const result = hand.result;
  const winnerSeats = new Set((result?.winners || []).map((w) => w.seat));
  const winningCards = new Set();
  if (result?.showdown?.length && result?.winners?.length) {
    const best = result.showdown.find((entry) => entry.seat === result.winners[0].seat);
    for (const card of best?.hand?.cards || []) winningCards.add(card);
  }

  dom.seats.innerHTML = view.players
    .map((player) => {
      const pos = seatPosition(player.seat, view.players.length);
      const vertical = pos.y >= 50 ? 'bottom' : 'top';
      const vx = 50 - pos.x;
      const vy = 50 - pos.y;
      const length = Math.max(1, Math.hypot(vx, vy));
      const betDx = (vx / length) * 70;
      const betDy = (vy / length) * 70;
      const classes = ['seat'];
      if (player.isHuman) classes.push('is-human');
      if (player.isActor && hand.status === 'betting') classes.push('is-active');
      if (player.folded) classes.push('is-folded');
      if (winnerSeats.has(player.seat)) classes.push('is-winner');
      if (player.eliminated) classes.push('is-eliminated');
      if (player.seat === view.viewerSeat) classes.push('is-viewer');

      const tags = [];
      if (player.isDealer) tags.push('<span class="tag tag-dealer">D</span>');
      if (player.isSmallBlind) tags.push('<span class="tag tag-blind">小盲</span>');
      if (player.isBigBlind) tags.push('<span class="tag tag-blind">大盲</span>');
      if (player.allIn) tags.push('<span class="tag tag-allin">全下</span>');
      if (player.folded) tags.push('<span class="tag tag-fold">弃牌</span>');
      if (player.isActor && hand.status === 'betting' && !player.allIn && !player.folded) {
        tags.push(`<span class="tag tag-actor">${player.isHuman ? '行动中' : '思考中'}</span>`);
      } else if (
        player.lastActionLabel &&
        !player.allIn &&
        !player.folded &&
        player.lastAction !== 'smallBlind' &&
        player.lastAction !== 'bigBlind'
      ) {
        tags.push(`<span class="tag tag-last">${escapeHtml(player.lastActionLabel)}</span>`);
      }
      if (player.eliminated) tags.push('<span class="tag tag-fold">出局</span>');

      const aria = [
        player.name,
        player.isHuman ? '人类玩家' : '电脑玩家',
        `筹码 ${formatChips(player.stack)}`,
        player.folded ? '已弃牌' : '',
        player.allIn ? '全下' : '',
        player.isDealer ? '庄家' : '',
      ]
        .filter(Boolean)
        .join('，');

      return `<div class="${classes.join(' ')}" style="left:${pos.x.toFixed(2)}%;top:${pos.y.toFixed(2)}%;z-index:${Math.round(pos.y * 2) + (player.isActor ? 200 : 0)};--bet-dx:${betDx.toFixed(1)}px;--bet-dy:${betDy.toFixed(1)}px" data-seat="${player.seat}" data-vertical="${vertical}" aria-label="${escapeHtml(aria)}">
        <div class="seat-bet">${hand.status === 'betting' && player.bet > 0 ? `<i class="chip-dot"></i>${formatChips(player.bet)}` : ''}</div>
        <div class="seat-plate">
          <div class="seat-main">
            <div class="seat-avatar${player.isHuman ? '' : ' is-ai'}">${player.isHuman ? (player.seat === view.viewerSeat ? '你' : '人') : 'AI'}</div>
            <div class="seat-info">
              <div class="seat-name">${escapeHtml(player.name)}</div>
              <div class="seat-stack"><i class="chip-dot"></i>${formatChips(player.stack)}</div>
            </div>
          </div>
          <div class="seat-cards">${holeCardsHtml(player, { mini: true })}</div>
          <div class="seat-tags">${tags.join('')}</div>
        </div>
      </div>`;
    })
    .join('');

  const community = [...hand.community];
  const boardSignature = `${hand.number}:${community.join(',')}`;
  const previousSignature = state.lastBoardSignature;
  const previousHand = previousSignature.split(':')[0];
  const previousCount =
    previousHand === String(hand.number) && previousSignature
      ? previousSignature.split(':')[1].split(',').filter(Boolean).length
      : 0;
  const boardCards = [];
  for (let i = 0; i < 5; i += 1) {
    if (community[i]) {
      const highlighted = winningCards.has(community[i]);
      const isNew = i >= previousCount;
      const extra = `${highlighted ? ' is-winning' : ''}${isNew ? ' card-enter' : ''}`;
      boardCards.push(cardHtml(community[i]).replace('playing-card', `playing-card${extra}`));
    } else {
      boardCards.push(cardPlaceholderHtml());
    }
  }
  dom.community.innerHTML = boardCards.join('');
  state.lastBoardSignature = boardSignature;

  dom.potValue.textContent = formatChips(hand.pot || 0);
  dom.potSub.textContent =
    hand.status === 'betting'
      ? hand.pot > 0
        ? '含本轮下注'
        : '盲注待下'
      : '本局已结算';

  dom.streetBadge.textContent =
    hand.status === 'complete'
      ? result?.type === 'showdown'
        ? '摊牌'
        : '结算'
      : hand.streetLabel;

  if (hand.status === 'betting') {
    const callText =
      hand.currentBet > 0
        ? `当前最高注 ${formatChips(hand.currentBet)}`
        : '尚未下注，可过牌或下注';
    dom.boardNote.textContent = callText;
  } else if (result?.type === 'fold') {
    dom.boardNote.textContent = `${result.winners?.[0]?.name || '赢家'} 收下底池`;
  } else if (result?.type === 'showdown') {
    dom.boardNote.textContent = result.winners?.length > 1 ? '平局分池' : '摊牌定胜负';
  }

  const bannerText =
    hand.status === 'complete' && result
      ? result.type === 'showdown'
        ? `摊牌 · ${result.winners.map((w) => w.name).join('、')} 赢得 ${formatChips(result.winners.reduce((sum, w) => sum + w.amount, 0))}`
        : `${result.winners[0]?.name || '赢家'} 赢得底池 ${formatChips(result.totalPot || 0)}`
      : '';
  if (bannerText) {
    dom.tableBanner.textContent = bannerText;
    dom.tableBanner.classList.add('is-visible');
  } else {
    dom.tableBanner.classList.remove('is-visible');
  }

  document.title =
    hand.status === 'complete'
      ? `本局结束 · ${result?.message || '德州牌桌'}`
      : `第 ${hand.number} 局 · ${hand.streetLabel} · 德州牌桌`;
}

/* ---------- 行动面板 ---------- */

function humanHasChips(view) {
  return view.players.some((player) => player.isHuman && player.stack > 0);
}

function renderOwnHand(view) {
  const viewer = view.viewerSeat === null ? null : view.players[view.viewerSeat];
  if (!viewer || !viewer.isHuman || !viewer.cardsVisible || viewer.hole.length < 2) return '';
  const handName = viewer.showdownHand?.name || '';
  return `<div class="own-hand">
    <div class="own-hand-cards">${viewer.hole.map((card) => cardHtml(card)).join('')}</div>
    <div class="own-hand-label">
      <strong>${viewer.seat === view.hand?.actorSeat ? '你的手牌' : '你的底牌'}</strong>
      ${handName ? `<span class="hand-rank">${escapeHtml(handName)}</span>` : '<span>仅你可见</span>'}
    </div>
  </div>`;
}

function actionButtons(legal) {
  if (!legal) return '';
  const disabled = state.busy ? ' disabled' : '';
  const buttons = [];
  buttons.push(
    `<button class="btn btn-fold" type="button" data-act="fold"${disabled} aria-keyshortcuts="F">弃牌<small>F</small></button>`,
  );
  if (legal.check) {
    buttons.push(
      `<button class="btn btn-check" type="button" data-act="check"${disabled} aria-keyshortcuts="C">过牌<small>C</small></button>`,
    );
  }
  if (legal.call) {
    const label = legal.call.allIn ? `跟注 ${formatChips(legal.call.amount)}（全下）` : `跟注 ${formatChips(legal.call.amount)}`;
    buttons.push(
      `<button class="btn btn-call" type="button" data-act="call"${disabled} aria-keyshortcuts="C">${label}<small>C</small></button>`,
    );
  }
  if (legal.raise) {
    const label = legal.currentBet === 0 ? '下注' : '加注';
    buttons.push(
      `<button class="btn btn-raise" type="button" data-act="raise-open"${disabled} aria-keyshortcuts="R">${label}<small>R</small></button>`,
    );
  }
  if (legal.allin && (legal.allin.isRaise || !legal.call)) {
    buttons.push(
      `<button class="btn btn-allin" type="button" data-act="allin"${disabled} aria-keyshortcuts="A">全下 ${formatChips(legal.allin.amount)}<small>A</small></button>`,
    );
  }
  return buttons.join('');
}

function quickRaiseValue(kind, legal) {
  const { currentBet, toCall, maxRaiseTo } = legal;
  const pot = state.view?.hand?.pot || 0;
  let value;
  if (kind === 'min') value = legal.minRaiseTo;
  else if (kind === 'half') value = currentBet + Math.round((pot + toCall) * 0.5);
  else if (kind === 'pot') value = currentBet + pot + toCall;
  else value = maxRaiseTo;
  return clamp(Number(value) || legal.minRaiseTo || 1, legal.minRaiseTo || 1, maxRaiseTo);
}

function raisePanel(legal) {
  const min = legal.minRaiseTo;
  const max = legal.maxRaiseTo;
  const current = clamp(state.raiseAmount ?? min, min, max);
  state.raiseAmount = current;
  const fill = max > min ? ((current - min) / (max - min)) * 100 : 100;
  const half = quickRaiseValue('half', legal);
  const pot = quickRaiseValue('pot', legal);
  const options = [
    { label: '最小', amount: min },
    { label: '½ 池', amount: half },
    { label: '底池', amount: pot },
    { label: '全下', amount: max },
  ];
  const unique = [];
  for (const option of options) {
    if (!unique.some((item) => item.amount === option.amount)) unique.push(option);
  }
  return `<div class="raise-panel" aria-label="加注金额">
    <div class="raise-head">
      <div class="raise-label">
        <span>${legal.currentBet === 0 ? '下注到' : '加注到'}（可用 ${formatChips(max)}）</span>
        <strong id="raise-amount">${formatChips(current)}</strong>
      </div>
      <div class="raise-actions">
        <button class="btn btn-ghost" type="button" data-act="cancel-raise">取消</button>
        <button class="btn btn-primary" type="button" data-act="confirm-raise" id="confirm-raise">确认${legal.currentBet === 0 ? '下注' : '加注'} ${formatChips(current)}</button>
      </div>
    </div>
    <div class="raise-range-row">
      <input class="raise-range" id="raise-range" type="range" min="${min}" max="${max}" value="${current}" step="1" style="--fill:${fill}%" aria-label="加注金额滑块" />
      <input class="raise-number" id="raise-number" type="number" min="${min}" max="${max}" value="${current}" step="1" inputmode="numeric" aria-label="加注金额" />
    </div>
    <div class="quick-bets">
      ${unique
        .map(
          (option) =>
            `<button class="quick-bet" type="button" data-quick-raise="${option.amount}">${option.label} · ${formatChips(option.amount)}</button>`,
        )
        .join('')}
    </div>
  </div>`;
}

function renderHumanTurn(view) {
  const hand = view.hand;
  const legal = hand.legalActions;
  if (!legal) {
    return renderWaiting(view, '协调中', '正在同步合法行动…');
  }
  if (state.raising && !legal.raise) state.raising = false;
  if (state.raising && legal.raise) {
    state.raiseAmount = clamp(state.raiseAmount ?? legal.raise.min, legal.raise.min, legal.raise.max);
  }

  const player = view.players[hand.actorSeat];
  const toCallText =
    legal.toCall > 0 ? `需跟注 ${formatChips(legal.toCall)}` : '可过牌';
  const hint = `${toCallText} · 底池 ${formatChips(hand.pot)} · ${hand.streetLabel}`;
  const shortNote = legal.shortAllIn
    ? '<div class="short-note">筹码不足以完成最小加注：只能全下（不足额加注）或跟注/弃牌。</div>'
    : legal.call?.allIn
      ? '<div class="short-note">你的筹码不足以完整跟注，跟注将自动全下。</div>'
      : '';

  return `<div class="turn-row">
    <div class="turn-identity">
      <span class="turn-dot"></span>
      <span class="turn-title">轮到你行动 · <span class="accent">${escapeHtml(player.name)}</span></span>
      <span class="turn-hint">${escapeHtml(hint)}</span>
    </div>
    <span class="turn-hint turn-hint-stack">筹码 ${formatChips(player.stack)}</span>
  </div>
  <div class="dock-body">
    ${renderOwnHand(view)}
    <div class="action-buttons">${actionButtons(legal)}</div>
  </div>
  ${shortNote}
  ${state.raising && legal.raise ? raisePanel(legal) : ''}`;
}

function renderWaiting(view, title, hint) {
  const hand = view.hand;
  const actor = hand?.actorSeat !== null && hand?.actorSeat !== undefined ? view.players[hand.actorSeat] : null;
  const seatChips = view.players
    .filter((player) => player.inHand && !player.folded)
    .map((player) => `<span class="waiting-seat" title="${escapeHtml(player.name)}">${player.isHuman ? '人' : 'AI'}</span>`)
    .join('');
  return `<div class="turn-row">
    <div class="turn-identity">
      <span class="turn-dot is-waiting"></span>
      <span class="turn-title">${escapeHtml(title)}</span>
      <span class="turn-hint">${escapeHtml(hint)}</span>
    </div>
    ${actor ? `<span class="turn-hint">${escapeHtml(actor.name)}</span>` : ''}
  </div>
  <div class="waiting">
    <div class="waiting-copy">
      <strong>${actor ? `${escapeHtml(actor.name)} 正在行动` : '等待下一步'}</strong>
      <span>${actor ? `当前底池 ${formatChips(hand.pot)} · ${hand.streetLabel}` : '牌桌状态同步中'}</span>
    </div>
    <div class="waiting-seats">${seatChips}</div>
  </div>`;
}

function renderThinking(view) {
  const hand = view.hand;
  const actor = view.players[hand.actorSeat];
  const viewer = view.viewerSeat === null ? null : view.players[view.viewerSeat];
  const humanFolded = viewer?.isHuman && viewer.folded;
  return `<div class="turn-row">
    <div class="turn-identity">
      <span class="turn-dot is-thinking"></span>
      <span class="turn-title">等待 <span class="accent">${escapeHtml(actor.name)}</span> 行动</span>
      <span class="turn-hint">${escapeHtml(hand.streetLabel)} · 底池 ${formatChips(hand.pot)}</span>
    </div>
    <span class="turn-hint">${humanFolded ? '你已弃牌' : '电脑对手'}</span>
  </div>
  <div class="dock-body">
    ${renderOwnHand(view)}
    <div class="thinking">
      <div class="thinking-avatar">AI</div>
      <div class="thinking-copy">
        <strong>${escapeHtml(actor.name)} 正在思考<span class="thinking-dots"><i></i><i></i><i></i></span></strong>
        <span>估算胜率、底池赔率与对手数量</span>
      </div>
    </div>
  </div>`;
}

function winnerHandFor(hand, seat) {
  return hand.result?.showdown?.find((entry) => entry.seat === seat)?.hand || null;
}

function renderResult(view) {
  const hand = view.hand;
  const result = hand.result;
  const gameOver = state.game?.status === 'gameOver' || view.gameOver;
  const humanOut = !humanHasChips(view);
  const winners = result?.winners || [];
  const names = winners.map((winner) => winner.name);
  const totalWon = winners.reduce((sum, winner) => sum + winner.amount, 0);
  const nextSeat = view.nextButtonSeat;
  const nextName = nextSeat !== null ? view.players[nextSeat]?.name : null;
  const mainWinner = winners[0];
  const winnerHand = mainWinner ? winnerHandFor(hand, mainWinner.seat) : null;
  const title = gameOver
    ? view.matchResult?.championSeat !== null && view.matchResult?.championSeat !== undefined
      ? `冠军 · ${escapeHtml(view.players[view.matchResult.championSeat].name)}`
      : '牌局结束'
    : humanOut
      ? '你已出局'
      : names.length > 1
        ? `<em>${escapeHtml(names.join('、'))}</em> 平分底池`
        : `<em>${escapeHtml(names[0] || '赢家')}</em> 赢得本局`;

  const winnerNames = names.join('、');
  const resultSub = gameOver
    ? `<span class="win-amount">${escapeHtml(winnerNames)} +${formatChips(totalWon)}</span>
       <span>底池 ${formatChips(result?.totalPot || 0)}</span>
       ${winnerHand ? `<span>${escapeHtml(winnerHand.name)}</span>` : ''}`
    : humanOut
      ? `<span>本局赢家 ${escapeHtml(winnerNames)}</span>
         <span class="win-amount">+${formatChips(totalWon)}</span>
         <span>你已出局，重新开局以继续</span>`
      : `<span class="win-amount">+${formatChips(totalWon)}</span>
         <span>底池 ${formatChips(result?.totalPot || 0)}</span>
         ${winnerHand ? `<span>${escapeHtml(winnerHand.name)}</span>` : ''}
         ${!gameOver && !humanOut && nextName ? `<span>下一局庄家：${escapeHtml(nextName)}</span>` : ''}`;

  const potPills = (result?.pots || [])
    .map((pot) => {
      const potWinners =
        pot.winners?.map((winner) => winner.name).join('、') ||
        (result?.type === 'fold' ? winners.map((winner) => winner.name).join('、') : '—');
      return `<span class="pot-pill">${escapeHtml(pot.name)} ${formatChips(pot.amount)} · ${escapeHtml(potWinners)}</span>`;
    })
    .join('');

  const actions = gameOver || humanOut
    ? `<button class="btn btn-primary btn-next" type="button" data-action="restart-match">重新开局</button>
       <button class="btn btn-secondary" type="button" data-action="open-setup">重新配置</button>`
    : `<button class="btn btn-primary btn-next" type="button" data-action="next-hand">下一局</button>
       <button class="btn btn-ghost" type="button" data-action="open-setup">重新配置</button>`;

  return `<div class="result-panel">
    <div class="result-emblem">${gameOver ? '♛' : humanOut ? '♠' : '♠'}</div>
    <div class="result-main">
      <div class="result-eyebrow">第 ${hand.number} 局 · ${result?.type === 'showdown' ? 'SHOWDOWN' : 'FOLD WIN'}</div>
      <h2 class="result-title">${title}</h2>
      <div class="result-sub">${resultSub}</div>
      <div class="pot-breakdown">${potPills}</div>
      ${
        winnerHand
          ? `<div class="result-winner-cards">${winnerHand.cards
              .slice(0, 5)
              .map((card) => cardHtml(card, { mini: true }))
              .join('')}</div>`
          : ''
      }
    </div>
    <div class="result-actions">${actions}</div>
  </div>`;
}

function renderDock() {
  const view = state.view;
  if (!view?.hand) {
    dom.actionDock.innerHTML = `<div class="dock-empty">
      <span class="dock-kicker">READY TO PLAY</span>
      <p>配置人类玩家、电脑对手、初始筹码与盲注，开始第一手牌。</p>
      <button class="btn btn-primary" type="button" data-action="open-setup">开始游戏</button>
    </div>`;
    return;
  }

  const hand = view.hand;
  if (hand.status === 'complete' || view.status === 'handComplete' || view.status === 'gameOver') {
    dom.actionDock.innerHTML = renderResult(view);
    return;
  }

  const actorSeat = hand.actorSeat;
  if (actorSeat === null || actorSeat === undefined) {
    dom.actionDock.innerHTML = renderWaiting(view, '等待发牌', '牌桌正在准备下一步');
    return;
  }

  const actor = view.players[actorSeat];
  if (actor?.isHuman) {
    dom.actionDock.innerHTML = renderHumanTurn(view);
  } else {
    dom.actionDock.innerHTML = renderThinking(view);
  }
}

/* ---------- 日志 ---------- */

function renderLog() {
  const logs = state.view?.logs || [];
  if (!logs.length) {
    dom.logList.innerHTML = `<div class="log-placeholder">
      <span class="log-placeholder-icon">♠</span>
      <p>牌局开始后，发牌、下注、边池与摊牌结果会实时记录在这里。</p>
    </div>`;
    dom.logHandCount.textContent = '第 0 局';
    return;
  }

  const nearBottom =
    dom.logList.scrollHeight - dom.logList.scrollTop - dom.logList.clientHeight < 90;
  const previousScroll = dom.logList.scrollTop;
  const shouldPin = state.logPinned || nearBottom;
  state.programmaticLogScroll = true;
  const items = [];
  for (const entry of logs) {
    if (entry.type === 'hand-start') {
      items.push(`<div class="log-entry hand-divider" role="separator"><span>第 ${entry.handNumber} 局</span></div>`);
      continue;
    }
    const type = entry.type ? ` type-${escapeHtml(entry.type)}` : '';
    items.push(`<div class="log-entry${type}">${escapeHtml(entry.text)}</div>`);
  }
  dom.logList.innerHTML = items.join('');
  dom.logHandCount.textContent = `第 ${state.view.handNumber} 局`;

  if (shouldPin) {
    dom.logList.scrollTop = dom.logList.scrollHeight;
    state.logPinned = true;
  } else {
    dom.logList.scrollTop = previousScroll;
  }
  requestAnimationFrame(() => {
    state.programmaticLogScroll = false;
  });
}

/* ---------- 总渲染 ---------- */

function renderAll() {
  if (state.game) state.view = state.game.getView();
  renderTopbar();
  renderTable();
  renderDock();
  renderLog();
  const canShowLog = Boolean(state.view?.hand);
  dom.logFab.classList.toggle('is-hidden', !canShowLog);
  dom.btnLogMobile.disabled = !canShowLog;
}

/* ---------- 游戏流程 ---------- */

function validateSetup(raw) {
  const humanCount = Number(raw.humanCount);
  const aiCount = Number(raw.aiCount);
  const startingChips = Number(raw.startingChips);
  const smallBlind = Number(raw.smallBlind);
  const bigBlind = Number(raw.bigBlind);

  if (!Number.isSafeInteger(humanCount) || humanCount < 1 || humanCount > 10) {
    return { error: '人类玩家数量必须为 1–10 人。' };
  }
  if (!Number.isSafeInteger(aiCount) || aiCount < 0 || aiCount > 9) {
    return { error: '电脑对手数量必须为 0–9 人。' };
  }
  const total = humanCount + aiCount;
  if (total < 2 || total > 10) {
    return { error: `玩家总数必须为 2–10 人，当前为 ${total} 人。` };
  }
  if (!isSafeInteger(startingChips, 1, MAX_CHIPS)) {
    return { error: `初始筹码必须是 1–${formatChips(MAX_CHIPS)} 的整数。` };
  }
  if (!Number.isSafeInteger(smallBlind) || smallBlind < 1) {
    return { error: '小盲必须是大于 0 的整数。' };
  }
  if (!Number.isSafeInteger(bigBlind) || bigBlind < 1) {
    return { error: '大盲必须是大于 0 的整数。' };
  }
  if (smallBlind > bigBlind) {
    return { error: '小盲不能大于大盲。' };
  }
  if (startingChips < bigBlind) {
    return { error: '初始筹码不能低于一个大盲。' };
  }
  return {
    config: {
      humanCount,
      aiCount,
      startingChips,
      smallBlind,
      bigBlind,
    },
  };
}

function startNewGame(config) {
  clearAiTimer();
  const game = createGameFromSetup({
    humanCount: config.humanCount,
    aiCount: config.aiCount,
    startingChips: config.startingChips,
    smallBlind: config.smallBlind,
    bigBlind: config.bigBlind,
    aiNames: AI_NAMES,
  });
  const firstView = game.startHand();
  state.game = game;
  state.view = firstView;
  state.started = true;
  state.busy = false;
  state.raising = false;
  state.raiseAmount = null;
  state.logPinned = true;
  state.lastHandNumber = 1;
  state.lastBoardSignature = '';
  state.config = { ...config };
  saveConfig(config);
  closeModal({ resume: false });
  renderAll();
  scheduleAiTurn();
  setScreenReader(`游戏开始，第 1 局，${game.players[game.hand.dealerSeat].name} 庄家。`);
}

function nextHand() {
  if (!state.game || state.game.status !== 'handComplete') return;
  if (!humanHasChips(state.view)) {
    toast('你已没有筹码，请重新开局或重新配置。', 'error');
    return;
  }
  clearAiTimer();
  state.busy = false;
  state.raising = false;
  state.raiseAmount = null;
  try {
    state.view = state.game.startHand();
    state.lastHandNumber = state.game.handNumber;
    state.logPinned = true;
    renderAll();
    scheduleAiTurn();
    const dealer = state.view.players[state.view.hand.dealerSeat]?.name;
    setScreenReader(`第 ${state.game.handNumber} 局开始，${dealer} 庄家。`);
  } catch (error) {
    toast(error.message || '无法开始下一局。', 'error');
  }
}

function restartMatch() {
  const config = { ...state.config };
  try {
    startNewGame(config);
  } catch (error) {
    toast(error.message || '重新开局失败。', 'error');
  }
}

function performHumanAction(action, amount = null) {
  if (!state.game || state.game.status !== 'playing' || state.busy) return;
  const view = state.view;
  const actorSeat = view?.hand?.actorSeat;
  if (actorSeat === null || actorSeat === undefined) return;
  const actor = view.players[actorSeat];
  if (!actor?.isHuman) return;

  state.busy = true;
  renderDock();
  try {
    const nextView = state.game.act(actorSeat, action, amount);
    state.view = nextView;
    state.busy = false;
    state.raising = false;
    state.raiseAmount = null;
    if (state.game.handNumber !== state.lastHandNumber) state.lastHandNumber = state.game.handNumber;
    renderAll();
    scheduleAiTurn();
  } catch (error) {
    state.busy = false;
    const message = error instanceof GameError ? error.message : error.message || '操作无效。';
    toast(message, 'error');
    renderDock();
    setScreenReader(message);
  }
}

/* ---------- 电脑行动 ---------- */

function clearAiTimer() {
  state.aiToken += 1;
  if (state.aiTimer !== null) {
    window.clearTimeout(state.aiTimer);
    state.aiTimer = null;
  }
}

function scheduleAiTurn() {
  clearAiTimer();
  if (!state.game || state.game.status !== 'playing') return;
  const view = state.view;
  const actorSeat = view?.hand?.actorSeat;
  if (actorSeat === null || actorSeat === undefined) return;
  const actor = view.players[actorSeat];
  if (!actor || actor.isHuman) return;

  const token = state.aiToken;
  const gameAtSchedule = state.game;
  const handAtSchedule = state.game.handNumber;
  const delay = AI_THINK_MIN + Math.random() * AI_THINK_RANGE;

  state.aiTimer = window.setTimeout(() => {
    state.aiTimer = null;
    if (
      token !== state.aiToken ||
      state.game !== gameAtSchedule ||
      state.game.status !== 'playing' ||
      state.game.handNumber !== handAtSchedule ||
      state.game.hand?.actorSeat !== actorSeat
    ) {
      return;
    }

    let decision = null;
    try {
      decision = chooseAiAction(state.game, actorSeat);
      if (token !== state.aiToken) return;
      state.view = state.game.act(actorSeat, decision.action, decision.amount);
    } catch (error) {
      if (token !== state.aiToken) return;
      // 防御性兜底：AI 决策异常时仍必须让牌局前进，不允许卡死。
      try {
        const legal = state.game.getLegalActions(actorSeat);
        if (!legal) throw error;
        if (legal.check) state.game.act(actorSeat, 'check');
        else if (legal.call) state.game.act(actorSeat, 'call');
        else state.game.act(actorSeat, 'fold');
        state.view = state.game.getView();
        console.warn('AI 决策兜底:', error);
      } catch (fallbackError) {
        toast(`电脑行动失败：${fallbackError.message}`, 'error');
        return;
      }
    }
    state.raising = false;
    state.raiseAmount = null;
    renderAll();
    scheduleAiTurn();
  }, delay);
}

/* ---------- 设置弹窗 ---------- */

function clampDraft(draft) {
  draft.humanCount = clamp(Number(draft.humanCount) || 1, 1, 10);
  draft.aiCount = clamp(Number(draft.aiCount) || 0, 0, 9);
  if (draft.humanCount + draft.aiCount > 10) draft.aiCount = 10 - draft.humanCount;
  if (draft.humanCount + draft.aiCount < 2) draft.aiCount = Math.max(0, 2 - draft.humanCount);
  draft.startingChips = clamp(Number(draft.startingChips) || 10000, 1, MAX_CHIPS);
  draft.smallBlind = clamp(Number(draft.smallBlind) || 1, 1, MAX_CHIPS);
  draft.bigBlind = clamp(Number(draft.bigBlind) || 1, 1, MAX_CHIPS);
  if (draft.smallBlind > draft.bigBlind) draft.smallBlind = draft.bigBlind;
  return draft;
}

function openSetup({ mode = 'auto' } = {}) {
  closeLogDrawer();
  const effectiveMode = mode === 'auto' ? (state.started ? 'reconfigure' : 'new') : mode;
  state.setupMode = effectiveMode;
  state.setupDraft = clampDraft({ ...state.config });
  state.setupOpen = true;
  state.rulesOpen = false;
  pauseForModal();
  renderSetupModal();
}

function renderSetupModal() {
  const draft = state.setupDraft;
  const isReconfigure = state.setupMode === 'reconfigure';
  const canClose = Boolean(state.game);
  dom.modalRoot.innerHTML = `<div class="modal-backdrop" data-modal-backdrop="setup">
    <section class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="setup-title">
      <div class="modal-head">
        ${canClose ? '<button class="modal-close" type="button" data-close-modal aria-label="关闭">×</button>' : ''}
        <div class="setup-hero">
          <div class="setup-logo" aria-hidden="true">♠</div>
          <div class="setup-heading">
            <div class="modal-kicker">${isReconfigure ? 'TABLE SETUP · RESET' : 'WELCOME TO THE TABLE'}</div>
            <h1 id="setup-title">${isReconfigure ? '重新配置牌桌' : '入座，开始牌局'}</h1>
            <p>无限注德州扑克 · 2–10 人 · 本地对战</p>
          </div>
        </div>
      </div>
      <div class="modal-body">
        <div class="setup-presets" aria-label="快速配置">
          <button class="preset" type="button" data-preset="headsUp">单挑 1v1</button>
          <button class="preset" type="button" data-preset="six">六人桌</button>
          <button class="preset" type="button" data-preset="full">九人满桌</button>
          <button class="preset" type="button" data-preset="hotseat">三人同屏</button>
        </div>

        <div class="setup-grid">
          <label class="field">
            <span class="field-label">人类玩家 <em>1–10 人</em></span>
            <span class="stepper">
              <button type="button" data-step="humanCount" data-delta="-1" aria-label="减少人类玩家">−</button>
              <input id="setup-humans" type="number" min="1" max="10" step="1" value="${draft.humanCount}" inputmode="numeric" aria-label="人类玩家数量" />
              <button type="button" data-step="humanCount" data-delta="1" aria-label="增加人类玩家">+</button>
            </span>
          </label>
          <label class="field">
            <span class="field-label">电脑对手 <em>0–9 人</em></span>
            <span class="stepper">
              <button type="button" data-step="aiCount" data-delta="-1" aria-label="减少电脑对手">−</button>
              <input id="setup-ais" type="number" min="0" max="9" step="1" value="${draft.aiCount}" inputmode="numeric" aria-label="电脑对手数量" />
              <button type="button" data-step="aiCount" data-delta="1" aria-label="增加电脑对手">+</button>
            </span>
          </label>
          <label class="field">
            <span class="field-label">初始筹码 <em>每人</em></span>
            <input class="text-input" id="setup-chips" type="number" min="1" max="${MAX_CHIPS}" step="100" value="${draft.startingChips}" inputmode="numeric" aria-label="初始筹码" />
          </label>
          <label class="field">
            <span class="field-label">盲注 <em>小盲 / 大盲</em></span>
            <span style="display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:7px">
              <input class="text-input" id="setup-sb" type="number" min="1" step="1" value="${draft.smallBlind}" inputmode="numeric" aria-label="小盲" />
              <span style="color:var(--muted-dark)">/</span>
              <input class="text-input" id="setup-bb" type="number" min="1" step="1" value="${draft.bigBlind}" inputmode="numeric" aria-label="大盲" />
            </span>
          </label>
        </div>

        <div class="players-summary">
          <div class="players-summary-copy">
            <strong id="setup-summary-text">1 名人类玩家 · 5 名电脑对手</strong>
            <span>总人数 <b id="setup-total" style="color:var(--gold-bright)">6</b> / 10 · 同屏多人时仅显示当前行动者底牌</span>
          </div>
          <div class="player-dots" id="setup-dots" aria-hidden="true"></div>
        </div>

        <div class="form-error" id="setup-error" role="alert"></div>
        ${isReconfigure ? '<p class="settings-warning">应用新配置将立即结束当前牌局，并重置所有玩家筹码与庄家按钮。</p>' : ''}
        <p class="form-note">标准规则：庄家按钮每局顺时针轮转，小盲/大盲强制下注；支持多人全下、主池/边池、平局余数筹码分配。</p>
        <div class="modal-actions">
          <button class="btn btn-primary modal-start" id="setup-start" type="button">${isReconfigure ? '应用配置并重新开局' : '入座开局'}</button>
        </div>
      </div>
    </section>
  </div>`;
  syncSetupSummary();
}

function syncSetupSummary() {
  const humansInput = document.getElementById('setup-humans');
  const aisInput = document.getElementById('setup-ais');
  if (!humansInput || !aisInput) return;
  const humans = clamp(Number(humansInput.value) || 0, 0, 10);
  const ais = clamp(Number(aisInput.value) || 0, 0, 9);
  const total = humans + ais;
  const summary = document.getElementById('setup-summary-text');
  const totalEl = document.getElementById('setup-total');
  const dots = document.getElementById('setup-dots');
  if (summary) summary.textContent = `${humans} 名人类玩家 · ${ais} 名电脑对手`;
  if (totalEl) totalEl.textContent = String(total);
  if (dots) {
    dots.innerHTML = Array.from({ length: 10 }, (_, i) => {
      if (i < humans) return '<i class="player-dot"></i>';
      if (i < total) return '<i class="player-dot is-ai"></i>';
      return '<i class="player-dot" style="opacity:.18;background:transparent"></i>';
    }).join('');
  }
}

function submitSetup() {
  const errorEl = document.getElementById('setup-error');
  const raw = {
    humanCount: document.getElementById('setup-humans')?.value,
    aiCount: document.getElementById('setup-ais')?.value,
    startingChips: document.getElementById('setup-chips')?.value,
    smallBlind: document.getElementById('setup-sb')?.value,
    bigBlind: document.getElementById('setup-bb')?.value,
  };
  const result = validateSetup(raw);
  if (result.error) {
    if (errorEl) errorEl.textContent = result.error;
    return;
  }
  try {
    startNewGame(result.config);
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message || '无法开始游戏。';
  }
}

function applyPreset(name) {
  const presets = {
    headsUp: { humanCount: 1, aiCount: 1 },
    six: { humanCount: 1, aiCount: 5 },
    full: { humanCount: 1, aiCount: 9 },
    hotseat: { humanCount: 3, aiCount: 0 },
  };
  const preset = presets[name];
  if (!preset) return;
  document.getElementById('setup-humans').value = preset.humanCount;
  document.getElementById('setup-ais').value = preset.aiCount;
  syncSetupSummary();
}

/* ---------- 规则弹窗 ---------- */

function openRules() {
  if (!state.game) return;
  closeLogDrawer();
  state.rulesOpen = true;
  state.setupOpen = false;
  pauseForModal();
  dom.modalRoot.innerHTML = `<div class="modal-backdrop" data-modal-backdrop="rules">
    <section class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="rules-title">
      <div class="modal-head">
        <button class="modal-close" type="button" data-close-modal aria-label="关闭">×</button>
        <div class="modal-kicker">HOW TO PLAY</div>
        <h1 class="modal-title" id="rules-title">德州扑克规则</h1>
        <p class="modal-sub">无限注（No-Limit）德州扑克 · 本作遵循标准现金桌/锦标赛通用下注规则。</p>
      </div>
      <div class="modal-body">
        <div class="rule-section">
          <h3>目标与牌型</h3>
          <p>用两张底牌与五张公共牌组成最佳五张牌。牌型从高到低：<strong>同花顺、四条、葫芦、同花、顺子、三条、两对、一对、高牌</strong>。A 可作最大或最小（A-2-3-4-5 为 5 高顺子）。</p>
        </div>
        <div class="rule-section">
          <h3>行动轮次</h3>
          <p>每局依次经过<strong>翻牌前、翻牌、转牌、河牌</strong>四轮下注，每轮发牌前先烧一张牌。每轮从庄家左手第一位仍有筹码的玩家开始行动（翻牌前从大盲左手第一位开始；单挑时翻牌前由庄家/小盲先行动，翻牌后由大盲先行动）。</p>
        </div>
        <div class="rule-section">
          <h3>合法操作</h3>
          <ul>
            <li><strong>弃牌</strong>：放弃本局已投入的筹码。</li>
            <li><strong>过牌</strong>：无人下注时选择不作下注。</li>
            <li><strong>跟注</strong>：补足到当前最高下注；筹码不足时自动全下跟注。</li>
            <li><strong>下注/加注</strong>：至少为一个完整大盲或上一次完整加注的增量；筹码不足以完成最小加注时，只能全下（不足额加注）。</li>
            <li><strong>全下</strong>：投入全部剩余筹码，可触发主池与边池。</li>
          </ul>
        </div>
        <div class="rule-section">
          <h3>全下、边池与平局</h3>
          <p>当玩家以不同筹码量全下时，按每人投入层级拆分<strong>主池与边池</strong>，每位玩家只能争夺自己有权参与的部分。已弃牌玩家的筹码作为死钱留在底池。摊牌后若牌力相同则平分对应底池；无法整除的余数筹码按<strong>庄家左手顺时针顺序</strong>逐一分配。</p>
        </div>
        <div class="rule-section">
          <h3>盲注与庄家</h3>
          <p>每局庄家按钮顺时针轮转，跳过已出局玩家。庄家左手第一位下小盲注，第二位下大盲注；筹码不足时以全部剩余筹码强制全下。单挑时庄家即为小盲。若所有对手弃牌，最后一名玩家直接赢得底池，无需摊牌。</p>
        </div>
        <div class="rule-section">
          <h3>快捷键</h3>
          <div class="rule-grid">
            <p><span class="rule-kbd">F</span>弃牌 · <span class="rule-kbd">C</span>过牌/跟注</p>
            <p><span class="rule-kbd">R</span>下注/加注 · <span class="rule-kbd">A</span>全下</p>
          </div>
        </div>
        <div class="rule-section">
          <h3>安装到设备</h3>
          <p>在手机或平板浏览器中打开本页面，使用 Safari「分享 → 添加到主屏幕」或 Chrome「安装应用」，即可像原生 App 一样离线运行。桌面端可使用随附的 macOS / Windows 安装包。</p>
        </div>
        <div class="modal-actions">
          <button class="btn btn-primary" type="button" data-close-modal>明白了</button>
        </div>
      </div>
    </section>
  </div>`;
}

/* ---------- 弹窗与暂停 ---------- */

function pauseForModal() {
  if (state.modalPaused) return;
  state.modalPaused = true;
  clearAiTimer();
}

function closeModal({ resume = true } = {}) {
  state.setupOpen = false;
  state.rulesOpen = false;
  dom.modalRoot.innerHTML = '';
  const wasPaused = state.modalPaused;
  state.modalPaused = false;
  if (resume && wasPaused && state.game?.status === 'playing') scheduleAiTurn();
}

function modalCloseAllowed() {
  return Boolean(state.game) || state.setupMode === 'reconfigure';
}

function openLogDrawer() {
  document.body.classList.add('log-open');
  state.logPinned = true;
  window.setTimeout(() => {
    state.programmaticLogScroll = true;
    dom.logList.scrollTop = dom.logList.scrollHeight;
    requestAnimationFrame(() => {
      state.programmaticLogScroll = false;
    });
  }, 50);
}

function closeLogDrawer() {
  document.body.classList.remove('log-open');
}

/* ---------- 事件绑定 ---------- */

dom.btnRules.addEventListener('click', () => {
  if (!state.game) {
    toast('先入座开局，再查看本局规则。');
    return;
  }
  openRules();
});

dom.btnSettings.addEventListener('click', () => {
  openSetup();
});

dom.btnLogMobile.addEventListener('click', () => {
  if (document.body.classList.contains('log-open')) closeLogDrawer();
  else if (state.game) openLogDrawer();
});

dom.logFab.addEventListener('click', () => {
  if (document.body.classList.contains('log-open')) closeLogDrawer();
  else if (state.game) openLogDrawer();
});

dom.btnLogClose.addEventListener('click', closeLogDrawer);
dom.logBackdrop.addEventListener('click', closeLogDrawer);

document.addEventListener('click', (event) => {
  if (!document.body.classList.contains('log-open')) return;
  if (event.target.closest('.log-panel, #log-fab, #btn-log-mobile')) return;
  closeLogDrawer();
});

dom.actionDock.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;

  if (button.dataset.action === 'open-setup') {
    openSetup();
    return;
  }
  if (button.dataset.action === 'next-hand') {
    nextHand();
    return;
  }
  if (button.dataset.action === 'restart-match') {
    restartMatch();
    return;
  }
  if (button.dataset.quickRaise) {
    const legal = state.view?.hand?.legalActions;
    if (!legal?.raise) return;
    state.raiseAmount = clamp(Number(button.dataset.quickRaise), legal.raise.min, legal.raise.max);
    syncRaiseControls();
    return;
  }

  const action = button.dataset.act;
  if (!action) return;
  if (action === 'fold') performHumanAction('fold');
  else if (action === 'check') performHumanAction('check');
  else if (action === 'call') performHumanAction('call');
  else if (action === 'allin') performHumanAction('allin');
  else if (action === 'raise-open') {
    const legal = state.view?.hand?.legalActions;
    if (!legal?.raise) return;
    state.raising = true;
    state.raiseAmount = legal.raise.min;
    renderDock();
    document.getElementById('raise-range')?.focus();
  } else if (action === 'cancel-raise') {
    state.raising = false;
    state.raiseAmount = null;
    renderDock();
  } else if (action === 'confirm-raise') {
    const legal = state.view?.hand?.legalActions;
    if (!legal?.raise) return;
    const amount = Number(state.raiseAmount);
    if (!Number.isSafeInteger(amount) || amount < legal.raise.min || amount > legal.raise.max) {
      toast(`加注额必须在 ${formatChips(legal.raise.min)}–${formatChips(legal.raise.max)} 之间。`, 'error');
      return;
    }
    performHumanAction('raise', amount);
  }
});

dom.actionDock.addEventListener('input', (event) => {
  const legal = state.view?.hand?.legalActions;
  if (!legal?.raise) return;
  if (event.target.id === 'raise-range') {
    state.raiseAmount = Number(event.target.value);
    syncRaiseControls();
  } else if (event.target.id === 'raise-number') {
    const raw = event.target.value === '' ? NaN : Number(event.target.value);
    state.raiseAmount = Number.isFinite(raw) ? raw : NaN;
    syncRaiseControls('number');
  }
});

dom.actionDock.addEventListener('change', (event) => {
  const legal = state.view?.hand?.legalActions;
  if (!legal?.raise) return;
  if (event.target.id === 'raise-number') {
    const value = clamp(Number(event.target.value) || legal.raise.min, legal.raise.min, legal.raise.max);
    state.raiseAmount = value;
    syncRaiseControls();
  }
});

function syncRaiseControls(source = null) {
  const legal = state.view?.hand?.legalActions;
  if (!legal?.raise) return;
  let value = Number(state.raiseAmount);
  if (!Number.isFinite(value)) value = legal.raise.min;
  const clamped = clamp(value, legal.raise.min, legal.raise.max);
  const range = document.getElementById('raise-range');
  const number = document.getElementById('raise-number');
  const amount = document.getElementById('raise-amount');
  const confirm = document.getElementById('confirm-raise');
  if (range && source !== 'range') range.value = String(clamped);
  if (number && source !== 'number') number.value = String(clamped);
  if (range) {
    const fill =
      legal.raise.max > legal.raise.min
        ? ((clamped - legal.raise.min) / (legal.raise.max - legal.raise.min)) * 100
        : 100;
    range.style.setProperty('--fill', `${fill}%`);
  }
  if (amount) amount.textContent = formatChips(clamped);
  if (confirm) {
    confirm.textContent = `确认${legal.currentBet === 0 ? '下注' : '加注'} ${formatChips(clamped)}`;
    const raw = Number(state.raiseAmount);
    confirm.disabled = !Number.isFinite(raw) || raw < legal.raise.min || raw > legal.raise.max;
  }
}

dom.modalRoot.addEventListener('click', (event) => {
  const target = event.target.closest('button');
  if (target) {
    if (target.dataset.step) {
      const field = target.dataset.step;
      const input = document.getElementById(field === 'humanCount' ? 'setup-humans' : 'setup-ais');
      if (input) {
        const delta = Number(target.dataset.delta) || 0;
        const min = field === 'humanCount' ? 1 : 0;
        const max = field === 'humanCount' ? 10 : 9;
        input.value = String(clamp((Number(input.value) || 0) + delta, min, max));
        syncSetupSummary();
      }
      return;
    }
    if (target.dataset.preset) {
      applyPreset(target.dataset.preset);
      return;
    }
    if (target.id === 'setup-start') {
      submitSetup();
      return;
    }
    if (target.dataset.closeModal !== undefined) {
      if (modalCloseAllowed()) closeModal();
      return;
    }
  }
  if (event.target.dataset.modalBackdrop === 'rules') closeModal();
});

dom.modalRoot.addEventListener('input', (event) => {
  if (event.target.closest('.modal')) syncSetupSummary();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (document.body.classList.contains('log-open')) {
      closeLogDrawer();
      return;
    }
    if (dom.modalRoot.children.length && modalCloseAllowed()) {
      closeModal();
      return;
    }
    if (state.raising) {
      state.raising = false;
      state.raiseAmount = null;
      renderDock();
    }
    return;
  }

  if (dom.modalRoot.children.length) return;
  if (document.body.classList.contains('log-open')) return;
  if (event.target.closest('input, textarea, select, button')) return;

  const view = state.view;
  if (!state.game || state.game.status !== 'playing' || !view?.hand?.isHumanTurn || state.busy) return;
  const legal = view.hand.legalActions;
  if (!legal) return;
  const key = event.key.toLowerCase();

  if (key === 'f' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    performHumanAction('fold');
  } else if (key === 'c' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    if (legal.check) performHumanAction('check');
    else if (legal.call) performHumanAction('call');
  } else if (key === 'r' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    if (!legal.raise) return;
    event.preventDefault();
    state.raising = true;
    state.raiseAmount = legal.raise.min;
    renderDock();
    document.getElementById('raise-range')?.focus();
  } else if (key === 'a' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    if (!legal.allin) return;
    event.preventDefault();
    performHumanAction('allin');
  }
});

dom.logList.addEventListener('scroll', () => {
  if (state.programmaticLogScroll) return;
  const nearBottom =
    dom.logList.scrollHeight - dom.logList.scrollTop - dom.logList.clientHeight < 70;
  state.logPinned = nearBottom;
});

/* ---------- 启动 ---------- */

function init() {
  renderAll();
  openSetup({ mode: 'new' });
  if (
    'serviceWorker' in navigator &&
    location.protocol.startsWith('http') &&
    !navigator.userAgent.includes('Electron') &&
    !window.Capacitor
  ) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        /* 离线安装失败不影响游戏 */
      });
    });
  }
}

// 自动化验收与调试入口，不参与游戏逻辑。
window.__holdem = {
  get state() {
    return state;
  },
  get game() {
    return state.game;
  },
  get view() {
    return state.view;
  },
  startNewGame,
  nextHand,
  restartMatch,
  performHumanAction,
  openSetup,
  openRules,
  renderAll,
};

init();
