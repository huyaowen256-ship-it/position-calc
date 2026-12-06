const Calc = (() => {
  function equity(state, price) {
    const { balance, longQty, longAvg, shortQty, shortAvg } = state;
    return balance + (price - longAvg) * longQty + (shortAvg - price) * shortQty;
  }

  function liquidationPrice(state, maintenanceRate) {
    const { balance, longQty, longAvg, shortQty, shortAvg } = state;
    const margin = maintenanceRate * Math.max(longQty, shortQty);
    const divisor = margin - (longQty - shortQty);
    if (Math.abs(divisor) < 1e-12) return null;
    const price = (balance - longAvg * longQty + shortAvg * shortQty) / divisor;
    return price > 0 ? price : null;
  }

  function snapshot(state, price, maintenanceRate) {
    const value = equity(state, price);
    const margin = maintenanceRate * Math.max(state.longQty, state.shortQty) * price;
    return {
      state,
      price,
      net: state.longQty - state.shortQty,
      margin,
      equity: value,
      liquidation: liquidationPrice(state, maintenanceRate),
      liquidated: value <= margin,
    };
  }

  // 追踪止盈：price 是激活价，extreme 是激活后最低跌到（平空）或最高涨到（平多），为空就按激活价，
  // callback 是回调比例（小数）。从 extreme 回调这么多就按触发价平仓。
  const isTrail = (operation) => operation === 'trailShort' || operation === 'trailLong';

  function trailPrices({ operation, price, extreme, callback }) {
    const turn = extreme ?? price;
    return {
      activation: price,
      extreme: turn,
      trigger: operation === 'trailShort' ? turn * (1 + callback) : turn * (1 - callback),
    };
  }

  // 这一步价格要走过的点，最后一个是成交价。
  function pathOf(step) {
    if (!isTrail(step.operation)) return [step.price];
    const { activation, extreme, trigger } = trailPrices(step);
    return [activation, extreme, trigger];
  }

  function applyStep(state, step, feeRate) {
    const { operation, quantity } = step;
    if (operation === 'price') return state;
    const next = { ...state };
    if (operation === 'deposit') {
      next.balance += quantity;
      return next;
    }
    const price = isTrail(operation) ? trailPrices(step).trigger : step.price;
    const isLong = operation === 'addLong' || operation === 'closeLong' || operation === 'trailLong';
    const qtyKey = isLong ? 'longQty' : 'shortQty';
    const avgKey = isLong ? 'longAvg' : 'shortAvg';
    const held = state[qtyKey];
    const average = state[avgKey];

    if (operation === 'addLong' || operation === 'addShort') {
      next[qtyKey] += quantity;
      next[avgKey] = (held * average + quantity * price) / next[qtyKey];
      next.balance -= quantity * price * feeRate;
    } else {
      const closed = Math.min(quantity ?? held, held);
      const profit = isLong ? price - average : average - price;
      next.balance += profit * closed - closed * price * feeRate;
      next[qtyKey] -= closed;
    }
    return next;
  }

  function crosses(price, from, to) {
    return price !== null && price >= Math.min(from, to) && price <= Math.max(from, to);
  }

  function runPlan(state, startPrice, steps, feeRate, maintenanceRate) {
    const start = snapshot(state, startPrice, maintenanceRate);
    let current = start;
    let failedAt = start.liquidated ? 0 : null;
    const results = steps.map((step, index) => {
      if (failedAt !== null) return { status: 'stopped', equity: 0 };
      const path = pathOf(step);
      let from = current.price;
      for (const point of path) {
        if (crosses(current.liquidation, from, point)) {
          failedAt = index + 1;
          return { status: 'liquidated', at: current.liquidation, equity: 0 };
        }
        from = point;
      }
      const fill = path.at(-1);
      const before = current.state;
      const next = applyStep(before, step, feeRate);
      current = snapshot(next, fill, maintenanceRate);
      if (current.liquidated) {
        failedAt = index + 1;
        return { ...current, status: 'liquidated', at: fill, equity: 0 };
      }
      const extra = isTrail(step.operation) ? {
        trail: trailPrices(step),
        closed: (step.operation === 'trailShort' ? before.shortQty - next.shortQty : before.longQty - next.longQty),
        realized: next.balance - before.balance,
      } : {};
      return { ...current, status: 'ok', ...extra };
    });
    return {
      start,
      results,
      failedAt,
      final: failedAt === null ? current : null,
      finalEquity: failedAt === null ? current.equity : 0,
    };
  }

  function atPrice(current, price, maintenanceRate) {
    if (!current || current.liquidated || crosses(current.liquidation, current.price, price)) {
      return { liquidated: true, equity: 0 };
    }
    const target = snapshot(current.state, price, maintenanceRate);
    return { liquidated: target.liquidated, equity: target.liquidated ? 0 : target.equity };
  }

  return { equity, liquidationPrice, snapshot, applyStep, runPlan, atPrice, isTrail, trailPrices, pathOf };
})();

Calc.accountView = function accountView(state, mark, { leverage, maintenanceRate }) {
  function position(quantity, average, difference) {
    const profit = difference * quantity;
    return {
      profit,
      returnRate: quantity ? profit / (quantity * average / leverage) * 100 : null,
      margin: quantity * mark / leverage,
    };
  }

  const long = position(state.longQty, state.longAvg, mark - state.longAvg);
  const short = position(state.shortQty, state.shortAvg, state.shortAvg - mark);
  const floatingProfit = long.profit + short.profit;
  const equity = state.balance + floatingProfit;
  const occupied = Math.max(long.margin, short.margin);
  const maintenance = maintenanceRate * Math.max(state.longQty, state.shortQty) * mark;
  return {
    long, short, floatingProfit, equity, occupied,
    available: equity - occupied,
    marginRatio: maintenance ? equity / maintenance * 100 : null,
    currentLeverage: equity ? (state.longQty + state.shortQty) * mark / equity : null,
    liquidation: Calc.liquidationPrice(state, maintenanceRate),
  };
};

if (typeof window !== 'undefined') window.Calc = Calc;
if (typeof module !== 'undefined') module.exports = Calc;
