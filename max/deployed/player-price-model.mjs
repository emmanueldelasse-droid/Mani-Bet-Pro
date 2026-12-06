export const PLAYER_PRICE_PROTOCOL = Object.freeze({
  id: 'player-points-fair-price-v1',
  simulation_only: true,
  history_days: 90,
  min_expected_return: 0.05,
  min_observations: 50,
  min_matches: 10,
  min_similar_points_observations: 12,
  min_similar_points_matches: 3,
  points_radius: 5,
  minutes_radius: 8,
  pooled_prior_weight: 24,
  description: 'On applique à la projection du jour les écarts entre points réels et prévus de joueurs ayant participé à des matchs antérieurs. On privilégie les projections proches en points et en minutes. La cote minimale vise 5 % de rendement théorique, remboursement inclus. Les probabilités sont conditionnelles à la participation du joueur.'
});

const protocol = PLAYER_PRICE_PROTOCOL;
const finite = Number.isFinite;
const sides = ['over', 'under', 'push'];

function timestamp(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return NaN;
  return Date.parse(value);
}

function identifier(value) {
  return typeof value === 'string' ? value.trim() : Number.isSafeInteger(value) ? String(value) : '';
}

function validMinutes(value) {
  return finite(value) && value >= 0;
}

// A revised observation is a single player-game. Keep its earliest verified
// version. A disagreement at exactly that timestamp cannot be resolved by order.
function earlierSamples(history, currentMatch, cutoff) {
  const unique = new Map();
  const oldest = cutoff - protocol.history_days * 86400000;
  for (const row of history) {
    if (!row) continue;
    const match = identifier(row.match_id), player = identifier(row.player_id);
    const available = timestamp(row.available_at);
    if (!match || !player || match === currentMatch || !finite(available) || available < oldest || available >= cutoff ||
        !finite(row.projected_points) || row.projected_points < 0 ||
        !Number.isSafeInteger(row.actual_points) || row.actual_points < 0) continue;
    const key = match + ':' + player, previous = unique.get(key);
    const minutes = validMinutes(row.projected_minutes) ? row.projected_minutes : null;
    if (!previous || available < previous.available) {
      unique.set(key, {match, available, forecast: row.projected_points, actual: row.actual_points, minutes, conflict: false});
    } else if (available === previous.available &&
        (row.projected_points !== previous.forecast || row.actual_points !== previous.actual || minutes !== previous.minutes)) {
      previous.conflict = true;
    }
  }
  return [...unique.values()].filter(row => !row.conflict);
}

function distribution(target, samples) {
  const all = {over: 0, under: 0, push: 0}, nearby = {...all}, local = {...all};
  const matches = new Set(), similarMatches = new Set();
  let similar = 0, localCount = 0, latest = null;
  const useMinutes = validMinutes(target.projected_minutes);

  for (const sample of samples) {
    matches.add(sample.match);
    if (latest === null || latest < sample.available) latest = sample.available;
    const score = Math.max(0, Math.round(target.projection + sample.actual - sample.forecast));
    const result = score > target.line ? 'over' : score < target.line ? 'under' : 'push';
    all[result]++;
    if (Math.abs(sample.forecast - target.projection) > protocol.points_radius) continue;
    nearby[result]++;
    similar++;
    similarMatches.add(sample.match);
    if (useMinutes && (sample.minutes === null || Math.abs(target.projected_minutes - sample.minutes) > protocol.minutes_radius)) continue;
    local[result]++;
    localCount++;
  }

  const training = {
    observations: samples.length, matches: matches.size, similar_points_observations: similar,
    similar_points_matches: similarMatches.size, local_observations: localCount, used_target_minutes: useMinutes && localCount > 0,
    latest_available_at: latest === null ? null : new Date(latest).toISOString()
  };
  if (samples.length < protocol.min_observations || matches.size < protocol.min_matches ||
      similar < protocol.min_similar_points_observations || similarMatches.size < protocol.min_similar_points_matches) {
    return {training, probabilities: null};
  }

  // Smooth only outcomes possible on this line. Half-point lines cannot push.
  const possiblePush = Number.isInteger(target.line);
  const possibleUnder = target.line > 0;
  const pooledTotal = samples.length + 1 + Number(possiblePush) + Number(possibleUnder);
  const probabilities = {};
  for (const side of sides) {
    const pseudoCount = Number(side === 'over' || (side === 'under' && possibleUnder) || (side === 'push' && possiblePush));
    const pooled = (all[side] + pseudoCount) / pooledTotal;
    const nearbyRate = (nearby[side] + protocol.pooled_prior_weight * pooled) / (similar + protocol.pooled_prior_weight);
    probabilities[side] = useMinutes && localCount ?
      (local[side] + protocol.pooled_prior_weight * nearbyRate) / (localCount + protocol.pooled_prior_weight) : nearbyRate;
  }
  return {training, probabilities};
}

function sidePrice(win, push, odds) {
  return {
    decimal_odds: odds,
    expected_return: odds * win + push - 1,
    break_even_decimal_odds: win > 0 ? (1 - push) / win : null,
    minimum_decimal_odds: win > 0 ? (1 + protocol.min_expected_return - push) / win : null
  };
}

/** Input prices are both sides of the same quoted line. Historical observations
 * are pregame projections joined to played final box scores by the ledger.
 * available_at must cover the real server availability of those observations. */
export function pricePlayerPoints(target = {}, history = []) {
  const base = {
    model_version: protocol.id, selected: false, side: null, reason: 'INVALID_INPUT',
    line: finite(target?.line) ? target.line : null, probabilities: null, prices: null, training: null,
    expected_return: null, minimum_decimal_odds: null, break_even_decimal_odds: null, decimal_odds: null
  };
  const match = identifier(target?.match_id), cutoff = timestamp(target?.at);
  if (!match || !finite(cutoff) || !Array.isArray(history) || !finite(target.projection) || target.projection < 0 ||
      !finite(target.line) || target.line < 0 || !Number.isSafeInteger(2 * target.line) ||
      !finite(target.over_odds) || target.over_odds <= 1 || !finite(target.under_odds) || target.under_odds <= 1) return base;

  const {training, probabilities} = distribution(target, earlierSamples(history, match, cutoff));
  if (!probabilities) return {...base, training, reason: 'INSUFFICIENT_HISTORY'};
  const prices = {
    OVER: sidePrice(probabilities.over, probabilities.push, target.over_odds),
    UNDER: sidePrice(probabilities.under, probabilities.push, target.under_odds)
  };
  const difference = prices.OVER.expected_return - prices.UNDER.expected_return;
  if (Math.abs(difference) < 1e-12) return {...base, training, probabilities, prices, reason: 'NO_UNIQUE_SIDE'};
  const side = difference > 0 ? 'OVER' : 'UNDER';
  const selected = prices[side].expected_return + 1e-12 >= protocol.min_expected_return;
  return {...base, ...prices[side], training, probabilities, prices, side, selected,
    reason: selected ? 'SELECTED' : 'BELOW_MIN_RETURN'};
}
