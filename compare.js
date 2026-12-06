'use strict';

// 拖动对比和图表用的纯计算。依赖 calc.js 里的 Calc。
const Compare = (() => {
  const floor100 = (value) => Math.floor(value / 100) * 100;
  const ceil100 = (value) => Math.ceil(value / 100) * 100;

  // 滑块和图共用的价格范围。
  function range({ price, stepPrices = [], liquidations = [] }) {
    let low = floor100(price * 0.3);
    let high = ceil100(price * 1.6);
    for (const value of [...stepPrices, ...liquidations]) {
      if (!(Number.isFinite(value) && value > 0)) continue;
      low = Math.min(low, floor100(value * 0.95));
      high = Math.max(high, ceil100(value * 1.05));
    }
    low = Math.max(50, low);
    high = Math.min(high, Math.max(ceil100(price * 4), low + 100));
    return { low, high };
  }

  // 某个状态在某个价格下的读数。current 是 Calc.snapshot 的结果，为空表示已经没有仓位（计划途中爆仓）。
  function at(current, price, maintenanceRate) {
    if (!current) return { liquidated: true, equity: 0, liquidation: null };
    const hit = Calc.atPrice(current, price, maintenanceRate);
    if (hit.liquidated) return { liquidated: true, equity: 0, liquidation: current.liquidation };
    const target = Calc.snapshot(current.state, price, maintenanceRate);
    const balance = current.state.balance;
    const gap = target.liquidation === null ? null : Math.abs(price - target.liquidation);
    return {
      liquidated: false,
      equity: target.equity,
      balance,
      floating: target.equity - balance,
      liquidation: target.liquidation,
      gap,
      gapPercent: gap === null ? null : gap / price * 100,
      net: target.net,
    };
  }

  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    const power = 10 ** Math.floor(Math.log10(raw));
    return [1, 2, 2.5, 5, 10].map((multiple) => multiple * power).find((step) => step >= raw - 1e-9);
  }

  // 落在 [low, high] 里的整齐刻度，大约 count 段。
  function ticks(low, high, count) {
    if (!(high > low) || count < 1) return [low];
    const step = niceStep((high - low) / count);
    const values = [];
    for (let value = Math.ceil(low / step - 1e-9) * step; value <= high + step * 1e-9; value += step) {
      values.push(Number(value.toFixed(10)));
    }
    return values;
  }

  // 图上方标签带的摆法。items: [{ x, width }]，x 是标签对准的位置。
  // 每个标签选一行（0 是最贴近图的一行）和一种对齐（居中、在竖线右边、在竖线左边），
  // 要求同一行的标签不重叠，任何标签的竖线不穿过它下面几行的标签。行数越少越好，其次尽量居中。
  function placeLabels(items, { min, max, gap = 8, maxLanes = 3 }) {
    const anchors = ['center', 'start', 'end'];
    const box = (item, anchor) => {
      let left = anchor === 'center' ? item.x - item.width / 2 : anchor === 'start' ? item.x + 4 : item.x - 4 - item.width;
      left = Math.min(Math.max(left, min), max - item.width);
      return { left, right: left + item.width };
    };
    let best = null;
    const choice = [];
    function score() {
      const lanes = Math.max(...choice.map((entry) => entry.lane)) + 1;
      const offCenter = choice.filter((entry) => entry.anchor !== 'center').length;
      return lanes * 100 + offCenter;
    }
    function valid() {
      for (let i = 0; i < choice.length; i++) {
        for (let j = 0; j < choice.length; j++) {
          if (i === j) continue;
          const a = choice[i];
          const b = choice[j];
          if (a.lane === b.lane && i < j && a.left < b.right + gap && b.left < a.right + gap) return false;
          if (b.lane < a.lane && items[i].x > b.left - 3 && items[i].x < b.right + 3) return false;
        }
      }
      return true;
    }
    function search(index, laneLimit) {
      if (index === items.length) {
        if (valid()) {
          const value = score();
          if (!best || value < best.score) best = { score: value, placed: choice.map((entry) => ({ ...entry })) };
        }
        return;
      }
      for (let lane = 0; lane < laneLimit; lane++) {
        for (const anchor of anchors) {
          choice.push({ lane, anchor, ...box(items[index], anchor) });
          search(index + 1, laneLimit);
          choice.pop();
        }
      }
    }
    if (!items.length) return { lanes: 0, placed: [] };
    for (let laneLimit = 1; laneLimit <= Math.max(maxLanes, items.length) && !best; laneLimit++) search(0, laneLimit);
    if (!best) {
      return { lanes: items.length, placed: items.map((item, index) => ({ lane: index, anchor: 'center', ...box(item, 'center') })) };
    }
    return { lanes: Math.max(...best.placed.map((entry) => entry.lane)) + 1, placed: best.placed };
  }

  // 追踪止盈：激活后最低（平多是最高）分别到几个价位时，在哪里平、平多少、落袋多少。
  // state 是这一步之前的仓位，step 里 price 是激活价，callback 是小数，extreme 是自己填的最低/最高（可为空）。
  function trailRows(state, step, feeRate) {
    const short = step.operation === 'trailShort';
    const chosen = step.extreme ?? step.price;
    const values = [0, 0.05, 0.1, 0.15, 0.2].map((offset) => step.price * (short ? 1 - offset : 1 + offset));
    if (!values.some((value) => Math.abs(value - chosen) < 0.005)) values.push(chosen);
    values.sort((a, b) => (short ? b - a : a - b));
    const held = short ? state.shortQty : state.longQty;
    return values.map((extreme) => {
      const probe = { ...step, extreme };
      const next = Calc.applyStep(state, probe, feeRate);
      return {
        extreme,
        trigger: Calc.trailPrices(probe).trigger,
        closed: held - (short ? next.shortQty : next.longQty),
        realized: next.balance - state.balance,
        chosen: Math.abs(extreme - chosen) < 0.005,
      };
    });
  }

  return { range, at, niceStep, ticks, placeLabels, trailRows };
})();

if (typeof module !== 'undefined') module.exports = Compare;
