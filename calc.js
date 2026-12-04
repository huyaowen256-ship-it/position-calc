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

  function applyStep(state, { operation, price, quantity }, feeRate) {
    if (operation === 'price') return state;
    const next = { ...state };
    if (operation === 'deposit') {
      next.balance += quantity;
      return next;
    }
    const isLong = operation === 'addLong' || operation === 'closeLong';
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
      if (crosses(current.liquidation, current.price, step.price)) {
        failedAt = index + 1;
        return { status: 'liquidated', at: current.liquidation, equity: 0 };
      }
      const next = applyStep(current.state, step, feeRate);
      current = snapshot(next, step.price, maintenanceRate);
      if (current.liquidated) {
        failedAt = index + 1;
        return { ...current, status: 'liquidated', at: step.price, equity: 0 };
      }
      return { ...current, status: 'ok' };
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

  return { equity, liquidationPrice, snapshot, applyStep, runPlan, atPrice };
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
