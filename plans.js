const Plans = (() => {
  const storageKey = 'eth-position-plans';
  const maxSteps = 60;
  const accountKeys = ['balance', 'longQty', 'longAvg', 'shortQty', 'shortAvg', 'price', 'fee', 'margin'];
  const stepKeys = ['price', 'operation', 'quantity'];
  const operations = new Set(['addLong', 'closeLong', 'addShort', 'closeShort', 'price', 'deposit', 'trailShort', 'trailLong']);
  // 追踪止盈多出来的两格：回调比例、最低/最高到哪。旧计划没有这两格，照样有效。
  const optionalStepKeys = ['callback', 'extreme'];
  const messages = {
    local: '只存在这台设备的浏览器里',
    connecting: '正在连接…',
    cloud: '存在你的账号里，只有你能看到，换手机或电脑打开也在',
    timeout: '暂时连不上，列表可能不全',
    readError: '保存的计划读不出来了',
  };

  function formatTime(milliseconds) {
    const date = new Date(milliseconds);
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + hours + ':' + minutes;
  }

  function normalizeName(name) {
    return Array.from(name.trim()).slice(0, 40).join('').trimEnd();
  }

  function hasStrings(object, keys) {
    return object && keys.every((key) => Object.hasOwn(object, key) && typeof object[key] === 'string');
  }

  function copyFields(object, keys) {
    return Object.fromEntries(keys.map((key) => [key, object[key]]));
  }

  function validStep(step) {
    return hasStrings(step, stepKeys) && operations.has(step.operation)
      && optionalStepKeys.every((key) => !Object.hasOwn(step, key) || typeof step[key] === 'string');
  }

  function copyStep(step) {
    const copy = copyFields(step, stepKeys);
    for (const key of optionalStepKeys) if (Object.hasOwn(step, key)) copy[key] = step[key];
    return copy;
  }

  function validate(body) {
    if (!body || typeof body.name !== 'string' || !body.name || body.name !== normalizeName(body.name)
      || !Number.isFinite(body.savedAt) || !Number.isFinite(new Date(body.savedAt).getTime())
      || !hasStrings(body.account, accountKeys)
      || (Object.hasOwn(body.account, 'leverage') && typeof body.account.leverage !== 'string')
      || !Array.isArray(body.steps) || body.steps.length > maxSteps
      || !Array.from(body.steps).every(validStep)) {
      return null;
    }
    const account = copyFields(body.account, accountKeys);
    if (Object.hasOwn(body.account, 'leverage')) account.leverage = body.account.leverage;
    return {
      name: body.name,
      savedAt: body.savedAt,
      account,
      steps: body.steps.map(copyStep),
    };
  }

  function makeBody(name, account, steps, count, savedAt = Date.now()) {
    return validate({
      name: normalizeName(name) || '第 ' + (count + 1) + ' 份 · ' + formatTime(savedAt),
      savedAt, account, steps,
    });
  }

  function collect(entries) {
    return entries.flatMap(([id, body]) => {
      const plan = validate(body);
      return typeof id === 'string' && id && plan ? [{ id, ...plan }] : [];
    }).sort((a, b) => b.savedAt - a.savedAt);
  }

  function createStore({ getStorage, claude, onChange, schedule = setTimeout, cancel = clearTimeout }) {
    let mode = 'local';
    let status = 'local';
    let ref = null;
    let unsubscribe;
    let wait;
    let disposed = false;
    let connection;
    const deleting = new Set();

    function readLocal() {
      try {
        const entries = JSON.parse(getStorage().getItem(storageKey));
        return Array.isArray(entries) ? collect(entries.map((entry) => [entry?.id, entry])) : [];
      } catch {
        return [];
      }
    }

    let list = readLocal();
    function notify() {
      onChange({ mode, status, message: messages[status], list });
    }

    function clearWait() {
      if (wait !== undefined) cancel(wait);
      wait = undefined;
    }

    async function connect() {
      if (typeof claude?.use !== 'function' || disposed) return;
      status = 'connecting';
      notify();
      let db, user, uid;
      try {
        db = await claude.use('db');
        user = await claude.use('user');
        if (db && user) uid = await user.id();
      } catch {}
      if (disposed) return;
      if (!uid) {
        status = 'local';
        notify();
        return;
      }
      mode = 'cloud';
      list = [];
      notify();
      let answered = false;
      let failed = false;
      function readError() {
        if (disposed || failed) return;
        failed = true;
        clearWait();
        status = 'readError';
        notify();
      }
      try {
        ref = db.collection('data/users/' + uid).doc('main').collection('plans');
        unsubscribe = ref.orderBy('savedAt', 'desc').limit(200).onSnapshot((snapshot) => {
          if (disposed || failed) return;
          list = collect(snapshot.docs.map((doc) => [doc.id, doc.data()]));
          if (snapshot.metadata?.fromCache === false) {
            answered = true;
            clearWait();
            status = 'cloud';
          }
          notify();
        }, readError);
        if (!answered && !failed && !disposed) {
          wait = schedule(() => {
            wait = undefined;
            status = 'timeout';
            notify();
          }, 10000);
        }
      } catch {
        readError();
      }
    }

    function start() {
      connection ??= connect();
      return connection;
    }

    function writeError(error) {
      return error?.code === 'quota_exceeded'
        ? '存的计划太多了，删掉几份再存' : '没存上，请再试一次';
    }

    function writeLocal(entries) {
      getStorage().setItem(storageKey, JSON.stringify(entries));
      list = entries;
      notify();
    }

    async function saveNew(name, account, steps) {
      const existing = mode === 'local' ? readLocal() : list;
      const body = makeBody(name, account, steps, existing.length);
      if (!body) return { ok: false, message: writeError() };
      try {
        if (mode === 'cloud') {
          await ref.doc().set(body);
        } else {
          const id = globalThis.crypto?.randomUUID?.() ?? Date.now() + '-' + Math.random().toString(36).slice(2);
          writeLocal([{ id, ...body }, ...existing].sort((a, b) => b.savedAt - a.savedAt));
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, message: writeError(error) };
      }
    }

    async function remove(id) {
      if (deleting.has(id)) return { ok: false };
      deleting.add(id);
      try {
        if (mode === 'cloud') await ref.doc(id).delete();
        else writeLocal(readLocal().filter((plan) => plan.id !== id));
        return { ok: true };
      } catch (error) {
        return { ok: false, message: writeError(error) };
      } finally {
        deleting.delete(id);
      }
    }

    function dispose() {
      disposed = true;
      clearWait();
      unsubscribe?.();
      unsubscribe = undefined;
    }

    notify();
    return { start, saveNew, remove, dispose };
  }

  return { createStore, makeBody, validate, formatTime, maxSteps };
})();

if (typeof window !== 'undefined') window.Plans = Plans;
if (typeof module !== 'undefined') module.exports = Plans;
