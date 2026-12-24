/* Codeforces API client.
   Codeforces allows one call every 2 seconds, so every request goes through a
   single queue that starts calls at least GAP_MS apart. The slot is shared
   through localStorage, so a reload or a second open tab can't break the limit.
   Identical requests that are already waiting share one call. Live-contest
   calls can jump the queue. Successful responses are cached so the screen
   still has data when Wi-Fi drops. */
(function () {
  const BASE = 'https://codeforces.com/api/';
  const GAP_MS = 2100;
  const SLOT_KEY = 'cf.api.lastCall';
  // Big downloads (all standings, the whole problemset, a full submission list) need longer on slow Wi-Fi.
  const SLOW = { 'contest.standings': 90000, 'problemset.problems': 90000, 'user.status': 45000 };
  const queue = [];
  let running = false;
  let lastCall = 0;

  CF.api = { online: true, lastError: null };

  function cacheKey(method, params) {
    return 'cache.' + method + '?' + new URLSearchParams(params).toString();
  }
  function sharedLast() {
    let t = 0;
    try { t = Number(localStorage.getItem(SLOT_KEY)) || 0; } catch (e) { /* storage blocked */ }
    // A value far in the future means the device clock was moved back: ignore it rather than stall forever.
    if (t > Date.now() + 10000) t = 0;
    if (lastCall > Date.now() + 10000) lastCall = Date.now();
    return Math.max(lastCall, t);
  }
  /* Check-and-claim the next slot. With the Web Locks API this is atomic across tabs, so two open
     tabs can never fire at the same moment. Returns true when this tab may call now. */
  async function takeSlot() {
    const attempt = () => {
      if (sharedLast() + GAP_MS > Date.now()) return false;
      claimSlot(Date.now());
      return true;
    };
    if (navigator.locks && navigator.locks.request) {
      try { return await navigator.locks.request('cf-api-slot', attempt); } catch (e) { /* fall through */ }
    }
    return attempt();
  }
  function claimSlot(t) {
    lastCall = t;
    try { localStorage.setItem(SLOT_KEY, String(t)); } catch (e) { /* storage blocked */ }
  }

  async function doFetch(method, params) {
    const url = BASE + method + '?' + new URLSearchParams(params).toString();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SLOW[method] && !params.count ? SLOW[method] : 20000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      const json = await res.json().catch(e => { if (e.name === 'AbortError') throw e; return null; });
      if (!json) {
        const err = new Error('HTTP ' + res.status);
        err.limited = res.status === 503 || res.status === 429;
        throw err;
      }
      if (json.status !== 'OK') {
        const err = new Error(json.comment || 'Codeforces API error');
        err.cf = true;
        err.limited = /limit exceeded/i.test(err.message);
        throw err;
      }
      return json.result;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('TIMED OUT');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /* Requests START at least GAP_MS apart (Codeforces' limit), but don't wait
     for each other to finish, so a big standings download can't hold up a
     quick verdict check. */
  async function pump() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const wait = sharedLast() + GAP_MS - Date.now();
        if (wait > 0) { await new Promise(r => setTimeout(r, Math.min(wait, GAP_MS * 3))); continue; }
        if (!(await takeSlot())) continue;   // another tab took it first
        const job = queue.shift();
        if (!job) break;
        run(job);
      }
    } finally { running = false; }
  }

  async function run(job) {
    try {
      const result = await doFetch(job.method, job.params);
      CF.api.online = true;
      CF.api.lastError = null;
      if (job.cache) CF.store.set(cacheKey(job.method, job.params), { t: Date.now(), r: result });
      job.resolve(result);
    } catch (e) {
      if (e.limited && job.tries < 3) {
        // Codeforces says we're too fast (another device on the same network?): back off and retry.
        job.tries++;
        claimSlot(Date.now() + 2000 * job.tries);
        queue.unshift(job);
        pump();
        return;
      }
      if (!e.cf) CF.api.online = false;
      CF.api.lastError = e.message;
      job.reject(e);
    }
  }
  function settle(job) { if (pending.get(job.key) === job) pending.delete(job.key); }

  /* call(method, params, {cache, priority}) -> Promise<result> */
  const pending = new Map();   // key -> job still waiting or running, so duplicates share it
  CF.api.call = function (method, params, opts) {
    opts = opts || {};
    params = params || {};
    const key = cacheKey(method, params);
    const same = pending.get(key);
    if (same) {
      if (opts.cache) same.cache = true;
      // A priority caller shouldn't wait behind the queue for a job that hasn't started.
      const i = queue.indexOf(same);
      if (opts.priority && i > 0) { queue.splice(i, 1); queue.unshift(same); }
      return same.promise;
    }
    const job = { key, method, params, cache: !!opts.cache, tries: 0 };
    job.promise = new Promise((resolve, reject) => {
      job.resolve = r => { settle(job); resolve(r); };
      job.reject = e => { settle(job); reject(e); };
    });
    pending.set(key, job);
    if (opts.priority) queue.unshift(job); else queue.push(job);
    pump();
    return job.promise;
  };

  CF.api.cached = function (method, params) {
    const c = CF.store.get(cacheKey(method, params || {}), null);
    return c ? c.r : null;
  };
})();
