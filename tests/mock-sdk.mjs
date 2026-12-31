// Stateful in-memory mocks for the tgcloud SDK (used by offline Node tests).

export class BotApiError extends Error {
  constructor(code, description, method = '', parameters = {}) {
    super(`${method || 'BotAPI'} failed (${code}): ${description}`);
    this.name = 'BotApiError';
    this.code = code;
    this.description = description;
    this.method = method;
    this.parameters = parameters;
  }
}

export class KvError extends Error {
  constructor(type, description, parameters = {}) {
    super(description);
    this.name = 'KvError';
    this.type = type;
    this.description = description;
    this.parameters = parameters;
  }
}

export class CacheError extends KvError {
  constructor(type, description, parameters = {}) {
    super(type, description, parameters);
    this.name = 'CacheError';
  }
}

export class TaskError extends Error {
  constructor(type, description, parameters = {}) {
    super(description);
    this.name = 'TaskError';
    this.type = type;
    this.description = description;
    this.parameters = parameters;
  }
}

export class EndpointError extends Error {
  constructor(description, parameters = {}) {
    super(description);
    this.name = 'EndpointError';
    this.parameters = parameters;
  }
}

export class InputFile {
  constructor(bytes, filename, opts = {}) {
    this.bytes = bytes;
    this.filename = filename;
    this.type = opts.type || 'application/octet-stream';
  }
}

function cloneJson(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function createKvStore(label) {
  const data = new Map();
  return {
    _data: data,
    async get(key) {
      if (typeof key !== 'string' || !key) throw new TypeError(`${label}.get key must be string`);
      return data.has(key) ? cloneJson(data.get(key)) : null;
    },
    async getMany(keys) {
      return keys.map((k) => (data.has(k) ? cloneJson(data.get(k)) : null));
    },
    async set(key, value) {
      if (value === null || value === undefined) {
        throw new TypeError(`${label}.set cannot store null/undefined`);
      }
      data.set(key, cloneJson(value));
      return true;
    },
    async add(key, value) {
      if (data.has(key)) return false;
      data.set(key, cloneJson(value));
      return true;
    },
    async replace(key, value) {
      if (!data.has(key)) return false;
      data.set(key, cloneJson(value));
      return true;
    },
    async delete(key) {
      return data.delete(key);
    },
    async incr(key, delta = 1, opts = {}) {
      if (!data.has(key)) {
        if (opts.create === false) return null;
        data.set(key, delta);
        return delta;
      }
      const cur = data.get(key);
      if (typeof cur !== 'number') throw new KvError('NOT_A_NUMBER', 'Not a number');
      const next = cur + delta;
      data.set(key, next);
      return next;
    },
    async decr(key, delta = 1) {
      return this.incr(key, -delta, { create: false });
    },
    async compareAndSwap(key, expected, value) {
      const cur = data.has(key) ? data.get(key) : null;
      const matches = JSON.stringify(cur) === JSON.stringify(expected);
      if (!matches) return { ok: false, value: cloneJson(cur) };
      data.set(key, cloneJson(value));
      return { ok: true, value: cloneJson(value) };
    },
    async list({ prefix = '', limit = 100 } = {}) {
      const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
      return { keys, cursor: null };
    },
    async entries({ prefix = '', limit = 100 } = {}) {
      const entries = [...data.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, limit)
        .map(([k, v]) => [k, cloneJson(v)]);
      return { entries, cursor: null };
    },
    _clear() {
      data.clear();
    },
  };
}

export const kv = createKvStore('kv');
export const cache = createKvStore('cache');

const state = {
  nextMsgId: 100,
  apiCalls: [],
  fetchCalls: [],
  enqueuedTasks: [],
  pinnedByChat: new Map(),
  apiHandler: null,
  fetchHandler: null,
};

export const api = new Proxy(
  {},
  {
    get(_target, method) {
      return async (params = {}) => {
        state.apiCalls.push({ method: String(method), params: cloneJson(params) });
        if (state.apiHandler) {
          const custom = await state.apiHandler(String(method), params);
          if (custom !== undefined) return custom;
        }
        if (method === 'sendMessage') {
          state.nextMsgId += 1;
          return { message_id: state.nextMsgId, chat: { id: params.chat_id }, text: params.text };
        }
        if (method === 'editMessageText') {
          return { message_id: params.message_id, chat: { id: params.chat_id }, text: params.text };
        }
        if (method === 'pinChatMessage') {
          state.pinnedByChat.set(params.chat_id, params.message_id);
          return true;
        }
        if (method === 'unpinAllChatMessages') {
          state.pinnedByChat.delete(params.chat_id);
          return true;
        }
        if (method === 'getChat') {
          const pid = state.pinnedByChat.get(params.chat_id);
          return {
            id: params.chat_id,
            pinned_message: pid ? { message_id: pid } : undefined,
          };
        }
        if (method === 'deleteMessage') return true;
        if (method === 'answerCallbackQuery') return true;
        if (method === 'getMe') return { id: 1, username: 'test_kettle_bot' };
        return true;
      };
    },
  },
);

export async function fetch(url, init = {}) {
  state.fetchCalls.push({ url: String(url), init });
  if (!state.fetchHandler) {
    throw new Error(`No mock fetchHandler configured for ${url}`);
  }
  const resp = await state.fetchHandler(String(url), init);
  const status = resp.status ?? 200;
  const headerMap = new Map();
  for (const [k, v] of Object.entries(resp.headers || {})) {
    headerMap.set(k.toLowerCase(), v);
  }
  let used = false;
  return {
    status,
    statusText: resp.statusText || (status === 200 ? 'OK' : 'ERR'),
    ok: status >= 200 && status < 300,
    url: String(url),
    headers: {
      get: (k) => headerMap.get(String(k).toLowerCase()) ?? null,
      has: (k) => headerMap.has(String(k).toLowerCase()),
      keys: () => headerMap.keys(),
      entries: () => headerMap.entries(),
    },
    get bodyUsed() {
      return used;
    },
    async text() {
      if (used) throw new TypeError('body used already');
      used = true;
      return typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body ?? '');
    },
    async json() {
      if (used) throw new TypeError('body used already');
      used = true;
      return typeof resp.body === 'string' ? JSON.parse(resp.body) : resp.body;
    },
  };
}

fetch.body = {
  json: (obj) => ({ __kind: 'json', data: obj }),
  form: (obj) => ({ __kind: 'form', data: obj }),
  text: (txt) => ({ __kind: 'text', data: String(txt) }),
};

export const tasks = {
  async enqueue(name, input = {}, opts = {}) {
    state.enqueuedTasks.push({ name, input: cloneJson(input), opts: cloneJson(opts) });
  },
};

export function resetMocks() {
  kv._clear();
  cache._clear();
  state.nextMsgId = 100;
  state.apiCalls = [];
  state.fetchCalls = [];
  state.enqueuedTasks = [];
  state.pinnedByChat.clear();
  state.apiHandler = null;
  state.fetchHandler = null;
}

export function setApiHandler(fn) {
  state.apiHandler = fn;
}

export function setFetchHandler(fn) {
  state.fetchHandler = fn;
}

export function getApiCalls(method) {
  return method ? state.apiCalls.filter((c) => c.method === method) : [...state.apiCalls];
}

export function getFetchCalls() {
  return [...state.fetchCalls];
}

export function getEnqueuedTasks() {
  return [...state.enqueuedTasks];
}

export default { api, fetch, cache, kv, tasks, InputFile, BotApiError, KvError, CacheError, TaskError, EndpointError };
