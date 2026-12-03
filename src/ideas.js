// Read side: assemble trading ideas with per-account results for a chosen scope.

import { all, getSettings, getAliases } from './db.js';
import { netOf, round } from './build.js';
import { applyRiskChecks } from './risk.js';
import { sentimentByDay, alignOf } from './sentiment.js';
import { bneDay } from './time.js';
import { loadPaths } from './path.js';

const WEEK = 7 * 86400000;

/**
 * Resolve the scope (which accounts count) from query params.
 * acct = 'all' | account id; firm = firm id. Returns {ids:Set|null, accounts}.
 */
export async function resolveScope(db, sample, q) {
  const accounts = await all(db, `SELECT a.*, f.name AS firm_name FROM accounts a LEFT JOIN prop_firms f ON f.id = a.firm_id
    WHERE a.is_sample = ? ORDER BY a.id`, sample);
  let list = accounts.filter((a) => a.status === 'active' || q.archived === '1');
  if (q.firm && q.firm !== 'all') list = list.filter((a) => String(a.firm_id) === String(q.firm));
  const acct = q.acct || 'all';
  if (acct.startsWith('kind:')) list = list.filter((a) => a.kind === acct.slice(5));     // e.g. all funded accounts
  else if (acct !== 'all') list = list.filter((a) => String(a.id) === String(acct));
  const all_ = (!q.firm || q.firm === 'all') && acct === 'all';
  return { ids: new Set(list.map((a) => a.id)), accounts, scoped: list, isAll: all_ };
}

/**
 * Load ideas touching [from, to) (by lead close time; open ideas always included when includeOpen).
 * Returns ideas with: lead, accounts[], net (scope), basisNet, risk, r, status, times, checklist, mistakes.
 */
export async function loadIdeas(db, { sample, scope, from = 0, to = 8.64e15, includeOpen = true, ideaIds = null }) {
  const params = [sample];
  let where = 'i.is_sample = ?';
  if (ideaIds) { where += ' AND i.id IN (SELECT value FROM json_each(?))'; params.push(JSON.stringify(ideaIds)); }
  const posWhere = ideaIds ? '' : ' AND p.open_time < ? AND (p.close_time IS NULL OR p.close_time >= ?)';
  const posParams = ideaIds ? [] : [to, from - WEEK];

  const positions = await all(db, `SELECT p.*, a.name AS account_name, a.role AS account_role, a.size AS account_size
      FROM positions p JOIN ideas i ON i.id = p.idea_id JOIN accounts a ON a.id = p.account_id
      WHERE ${where}${posWhere} ORDER BY p.open_time`, ...params, ...posParams);
  const ids = [...new Set(positions.map((p) => p.idea_id))];
  if (!ids.length) return [];
  const idsJson = JSON.stringify(ids);
  const [ideas, checks, items, mist, shots, links] = await Promise.all([
    all(db, `SELECT i.*, s.name AS strategy_name, a.name AS lead_name FROM ideas i LEFT JOIN strategies s ON s.id = i.strategy_id
      JOIN accounts a ON a.id = i.account_id WHERE i.id IN (SELECT value FROM json_each(?))`, idsJson),
    all(db, 'SELECT idea_id, item_id, checked FROM trade_checks WHERE idea_id IN (SELECT value FROM json_each(?))', idsJson),
    all(db, "SELECT id, strategy_id FROM checklist_items WHERE kind = 'trade' AND active = 1"),
    all(db, 'SELECT idea_id, mistake_id FROM idea_mistakes WHERE idea_id IN (SELECT value FROM json_each(?))', idsJson),
    all(db, 'SELECT idea_id, COUNT(*) AS n FROM screenshots WHERE idea_id IN (SELECT value FROM json_each(?)) GROUP BY idea_id', idsJson),
    all(db, 'SELECT idea_id, COUNT(*) AS n FROM idea_links WHERE idea_id IN (SELECT value FROM json_each(?)) GROUP BY idea_id', idsJson),
  ]);
  const itemsByStrat = {};
  for (const it of items) (itemsByStrat[it.strategy_id] ||= new Set()).add(it.id);
  const checksByIdea = {};
  for (const c of checks) if (c.checked) (checksByIdea[c.idea_id] ||= new Set()).add(c.item_id);
  const mistByIdea = {};
  for (const m of mist) (mistByIdea[m.idea_id] ||= []).push(m.mistake_id);
  const shotsByIdea = Object.fromEntries(shots.map((s) => [s.idea_id, s.n]));
  const linksByIdea = Object.fromEntries(links.map((s) => [s.idea_id, s.n]));
  const posByIdea = {};
  for (const p of positions) (posByIdea[p.idea_id] ||= []).push(p);
  const settings0 = await getSettings(db);
  const paths = await loadPaths(db, positions, settings0.riskGraceSec);

  const out = [];
  for (const idea of ideas) {
    const ps = posByIdea[idea.id] || [];
    const agg = aggregate(idea, ps, scope, paths);
    if (!agg) continue;
    if (agg.status === 'closed' && (agg.close_time < from || agg.close_time >= to)) continue;
    if (agg.status === 'open' && !includeOpen) continue;
    const stratItems = itemsByStrat[idea.strategy_id] || new Set();
    const ticked = checksByIdea[idea.id] || new Set();
    const done = [...ticked].filter((id) => stratItems.has(id)).length;
    const missed = [...stratItems].filter((id) => !ticked.has(id));
    out.push({
      id: idea.id, symbol: idea.symbol, direction: idea.direction, lead_account_id: idea.account_id, lead_name: idea.lead_name,
      strategy_id: idea.strategy_id, strategy_name: idea.strategy_name, rating: idea.rating, emotion: idea.emotion,
      reviewed: !!idea.reviewed_at, washed: !!idea.washed, has_notes: !!(idea.notes && idea.notes.trim()),
      screenshots: shotsByIdea[idea.id] || 0, links: linksByIdea[idea.id] || 0,
      checklistTotal: stratItems.size, checklistDone: done, checklistMissed: missed, mistakes: mistByIdea[idea.id] || [],
      ...agg,
    });
  }
  if (out.length) {
    // risk limits per account (per idea and per day) and the day's market sentiment
    const [settings, aliases, accRows] = await Promise.all([getSettings(db), getAliases(db),
      scope && scope.accounts ? scope.accounts : all(db, 'SELECT * FROM accounts WHERE is_sample = ?', sample)]);
    applyRiskChecks(out, new Map(accRows.map((a) => [a.id, a])), settings.riskTolerancePct, scope && scope.ids ? scope.ids : null);
    const days = out.map((i) => bneDay(i.open_time)).sort();
    const sent = await sentimentByDay(db, sample, days[0], days[days.length - 1]);
    for (const i of out) Object.assign(i, alignOf(i.symbol, i.direction, sent.get(bneDay(i.open_time)), aliases));
  }
  return out.sort((a, b) => b.open_time - a.open_time);
}

export function aggregate(idea, ps, scope, paths = null) {
  if (!ps.length) return null;
  const lead = ps.filter((p) => p.account_id === idea.account_id);
  const base = lead.length ? lead : ps;
  const open_time = Math.min(...base.map((p) => p.open_time));
  const status = base.some((p) => p.status === 'open') ? 'open' : 'closed';
  const close_time = status === 'closed' ? Math.max(...base.map((p) => p.close_time || 0)) : null;

  const byAcct = new Map();
  for (const p of ps) {
    if (!byAcct.has(p.account_id)) byAcct.set(p.account_id, { account_id: p.account_id, name: p.account_name, role: p.account_role, size: p.account_size, positions: 0, volume: 0, net: 0, risk: 0, riskKnown: true, floating: 0, lead: p.account_id === idea.account_id,
      gross: 0, commission: 0, swap: 0, fee: 0 });
    const a = byAcct.get(p.account_id);
    a.positions++; a.volume += p.volume; a.net += netOf(p);
    // gross = trading result before costs (open positions: realised so far + floating)
    a.gross += (p.profit || 0) + (p.status === 'open' ? (p.floating || 0) : 0);
    a.commission += p.commission || 0; a.swap += p.swap || 0; a.fee += p.fee || 0;
    if (p.risk > 0) a.risk += p.risk; else a.riskKnown = false;
    if (p.status === 'open') a.floating += p.floating || 0;
  }
  const accounts = [...byAcct.values()].map((a) => ({
    ...a, volume: round(a.volume, 2), net: round(a.net, 2), gross: round(a.gross, 2), commission: round(a.commission, 2),
    swap: round(a.swap, 2), fee: round(a.fee, 2), costs: round(a.commission + a.swap + a.fee, 2), risk: a.riskKnown ? round(a.risk, 2) : null,
    r: a.riskKnown && a.risk > 0 ? round(a.net / a.risk, 2) : null, floating: round(a.floating, 2),
  })).sort((x, y) => (y.lead - x.lead) || x.account_id - y.account_id);
  // connector 1.02: risk = the peak combined open risk (stop moves counted), plus drawdown and best point in R
  for (const a of accounts) {
    const pth = paths && paths.get(idea.id + '|' + a.account_id);
    if (!pth) continue;
    a.initialRisk = a.risk;
    if (pth.peak > 0) { a.risk = pth.peak; a.r = round(a.net / pth.peak, 2); }
    const basisR = a.risk > 0 ? a.risk : null;
    a.path = { peak: pth.peak ?? null, initial: pth.initial ?? a.initialRisk, transient: pth.transient ?? null,
      mae: pth.mae ?? null, mfe: pth.mfe ?? null, mae_t: pth.mae_t ?? null, mfe_t: pth.mfe_t ?? null, partial: !!pth.partial,
      mae_r: basisR && pth.mae != null ? round(pth.mae / basisR, 2) : null, mfe_r: basisR && pth.mfe != null ? round(pth.mfe / basisR, 2) : null };
  }

  const inScope = scope && scope.ids ? accounts.filter((a) => scope.ids.has(a.account_id)) : accounts;
  if (!inScope.length) return null;
  const basis = inScope.find((a) => a.lead) || inScope[0];
  const net = round(inScope.reduce((s, a) => s + a.net, 0), 2);
  const sum = (k) => round(inScope.reduce((s, a) => s + a[k], 0), 2);
  return {
    open_time, close_time, status, accounts,
    lead_positions: lead.length, copies: ps.length - lead.length,
    net, basisNet: basis.net,
    gross: sum('gross'), commission: sum('commission'), swap: sum('swap'), fee: sum('fee'), costs: sum('costs'), basis_account_id: basis.account_id, risk: basis.risk, r: basis.r,
    initialRisk: basis.initialRisk ?? basis.risk, path: basis.path || null,
    floating: round(inScope.reduce((s, a) => s + a.floating, 0), 2),
  };
}
