import test from 'node:test';
import assert from 'node:assert/strict';
import {PLAYER_PRICE_PROTOCOL, pricePlayerPoints} from '../player-price-model.mjs';

const target = {match_id: '99999', at: '2026-12-06T15:00:00.000Z', projection: 20,
  projected_minutes: 28, line: 19.5, over_odds: 2.1, under_odds: 1.83};
const prior = '2026-12-05T05:30:00.000Z';
function observations(points, count = 100) {
  return Array.from({length: count}, (_, i) => ({
    match_id: String(10000 + Math.floor(i / 5)), player_id: String(1000 + i % 5),
    projected_points: 20, projected_minutes: 28, actual_points: points(i), available_at: prior
  }));
}
const approximate = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, a + ' != ' + b);

test('holding the projection and line fixed, a higher genuine price can change a pass to a selection', () => {
  const history = observations(i => i % 25 < 13 ? 23 : 17);
  const low = pricePlayerPoints({...target, over_odds: 1.76}, history);
  const high = pricePlayerPoints(target, history);
  assert.deepEqual(high.probabilities, low.probabilities);
  assert.equal(low.selected, false);
  assert.equal(high.selected, true);
  assert.equal(high.side, 'OVER');
  assert.equal(high.probabilities.push, 0);
  approximate(high.probabilities.over + high.probabilities.under, 1);
  approximate(high.minimum_decimal_odds * high.probabilities.over, 1.05);
  approximate(high.break_even_decimal_odds * high.probabilities.over, 1);
  assert.equal(high.model_version, PLAYER_PRICE_PROTOCOL.id);
});

test('on whole-number lines a push pays the original stake, and a half-point line cannot push', () => {
  const history = observations(i => i < 50 ? 23 : i < 80 ? 20 : 18);
  const bet = pricePlayerPoints({...target, line: 20}, history);
  const {over, under, push} = bet.probabilities;
  assert.ok(push > 0.25 && push < 0.35);
  approximate(over + under + push, 1);
  approximate(bet.prices.OVER.expected_return, over * (target.over_odds - 1) - under);
  approximate(bet.prices.UNDER.expected_return, under * (target.under_odds - 1) - over);
  approximate(bet.prices.OVER.minimum_decimal_odds * over + push, 1.05);
  assert.equal(pricePlayerPoints({...target, line: 20.5}, history).probabilities.push, 0);
});

test('both sides are priced even if the profitable side is opposite the direction of the point estimate', () => {
  const result = pricePlayerPoints({...target, line: 20.5, over_odds: 2.2, under_odds: 1.7},
    observations(i => i < 80 ? 24 : 16));
  assert.equal(result.side, 'OVER');
  assert.equal(result.selected, true);
});

test('future and simultaneous knowledge, the current game, DNP and duplicate player-games cannot enter training', () => {
  const history = observations(i => i < 52 ? 23 : 17);
  const unsafe = [{...history[0], match_id: 'ZZ', actual_points: 100, available_at: '2025-12-01T04:30:00.000Z'},
    {...history[0], match_id: 'AA', actual_points: 100, available_at: target.at},
    {...history[0], match_id: 'BB', actual_points: 100, available_at: '2026-12-07T04:30:00.000Z'},
    {...history[0], match_id: target.match_id, actual_points: 100},
    {...history[0], match_id: 'CC', actual_points: null},
    {...history[0], available_at: '2026-12-05T06:00:00.000Z', actual_points: 99},
    history[0]];
  assert.deepEqual(pricePlayerPoints(target, [...unsafe, ...history]), pricePlayerPoints(target, history));
  const collision = {...history[0], actual_points: 99};
  const left = pricePlayerPoints(target, [collision, ...history]);
  assert.equal(left.training.observations, 99);
  assert.deepEqual(left, pricePlayerPoints(target, [...history, collision]));
});

test('conditions on forecast minutes when available and retains a points-only estimate otherwise', () => {
  const history = observations(i => i % 2 ? 26 : 15).map((row, i) => ({...row, projected_minutes: i % 2 ? 34 : 18}));
  const starter = pricePlayerPoints({...target, projected_minutes: 34}, history);
  const bench = pricePlayerPoints({...target, projected_minutes: 18}, history);
  assert.ok(starter.probabilities.over > bench.probabilities.over);
  assert.equal(bench.training.local_observations, 50);
  const noMinutes = pricePlayerPoints({...target, projected_minutes: null}, history);
  const noHistoricalMinutes = pricePlayerPoints(target, history.map(row => ({...row, projected_minutes: null})));
  assert.equal(noMinutes.training.used_target_minutes, false);
  assert.equal(noHistoricalMinutes.training.used_target_minutes, false);
  assert.deepEqual(noHistoricalMinutes.probabilities, noMinutes.probabilities);
});

test('holds on insufficient distinct games, insufficient comparable roles or incomplete two-sided odds', () => {
  const rows = observations(() => 21);
  const repeatedGame = rows.map((row, i) => ({...row, match_id: '12345', player_id: String(i + 1)}));
  for (const history of [rows.slice(0, 40), repeatedGame, rows.map(row => ({...row, projected_points: 5}))]) {
    const result = pricePlayerPoints(target, history);
    assert.equal(result.selected, false);
    assert.equal(result.reason, 'INSUFFICIENT_HISTORY');
    assert.equal(result.prices, null);
  }
  for (const patch of [{under_odds: null}, {projection: null}, {line: 12.25}, {at: '2026-12-06'}]) {
    assert.equal(pricePlayerPoints({...target, ...patch}, rows).reason, 'INVALID_INPUT');
  }
  const tied = pricePlayerPoints({...target, over_odds: 1.9, under_odds: 1.9}, observations(i => i % 2 ? 23 : 16));
  assert.equal(tied.reason, 'NO_UNIQUE_SIDE');
  assert.equal(tied.selected, false);
});

test('zero-point floor does not assign probability to negative scores', () => {
  const rows = observations(i => i % 2 ? 0 : 1).map(row => ({...row, projected_points: 2}));
  const bet = pricePlayerPoints({...target, projection: 0.5, line: 0}, rows);
  assert.equal(bet.probabilities.under, 0);
  assert.equal(bet.prices.UNDER.minimum_decimal_odds, null);
  approximate(bet.probabilities.push + bet.probabilities.over, 1);
});
