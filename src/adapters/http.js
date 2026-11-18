'use strict';

/**
 * HTTP 拉取适配器（第三方接口 = 供数链路；对齐执行文档 03 §4.1）
 *
 * 契约：
 *   - 只有 **pull** 能力，不可被 GQL 直接查询（禁注册为 `datasource` kind）；
 *   - 只做「请求 → 规范化 → 返回 `object[]`」，**禁 filter / 排序 / 聚合**
 *     （无下推能力，整量取回，求值只在 core）；
 *   - 失败一律**显式抛错**（禁静默成空数组）：非 2xx / 响应体非 JSON / `pick` 结果非数组
 *     均抛 `HttpAdapterError`；成功且 0 条 ⇒ 返回 `[]`（合法结果，与失败可区分）；
 *   - 不做重试、不做分页循环（分页由调用方按 `params` 多次调用）。
 */

/** 缺省请求超时（毫秒）。供数链路必须有界失败——缺省不设超时会让请求永久挂起。 */
const HTTP_DEFAULT_TIMEOUT_MS = 30000;

/** HTTP 适配器错误（携 `status` / `url`；`name = 'HttpAdapterError'`） */
class HttpAdapterError extends Error {
  constructor(message, { status = null, url = null } = {}) {
    super(message);
    this.name = 'HttpAdapterError';
    this.status = status;
    this.url = url;
  }
}

/**
 * HTTP 拉取适配器。
 * @param {object} spec
 * @param {string} spec.baseUrl                    接口基址
 * @param {'GET'|'POST'} [spec.method='GET']
 * @param {object} [spec.headers]                  额外请求头
 * @param {(params: object) => string} [spec.path] 由参数拼路径（缺省用 `baseUrl` 原样）
 * @param {(json: any) => object[]} [spec.pick]    从响应 JSON 取文档数组（缺省：响应本身须为数组）
 * @param {(row: object) => object} [spec.map]     逐文档字段映射（缺省：原样）
 * @param {Function} [spec.fetchImpl]              注入 fetch（测试用）
 * @param {number} [spec.timeoutMs=30000]          超时毫秒（必须为正数；0 / 负数 / 非数值抛 TypeError）
 * @returns {{ fetch: (params?: object) => Promise<object[]> }}
 */
/** spec 形状校验 + fetch 实现解析（注入 fetchImpl 优先，缺省用内置 fetch；无则显式抛错） */
function _httpFetchImpl(spec) {
  if (!spec || typeof spec.baseUrl !== 'string' || !spec.baseUrl) {
    throw new TypeError('createHttpAdapter 需要 spec.baseUrl');
  }
  const doFetch = spec.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) {
    throw new Error('createHttpAdapter 需要 fetch（Node >= 18 内置）或注入 spec.fetchImpl');
  }
  return doFetch;
}

/**
 * 解析超时毫秒：缺省（undefined）取 `HTTP_DEFAULT_TIMEOUT_MS`；
 * 非有限数 / 0 / 负数一律抛 `TypeError`——不允许静默退回「无超时」。
 */
function _resolveTimeoutMs(value) {
  if (value === undefined) return HTTP_DEFAULT_TIMEOUT_MS;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`timeoutMs 必须是正数（毫秒），收到：${String(value)}`);
  }
  return value;
}

/** 构造请求 init（POST 注入 JSON 体；恒挂 AbortSignal 超时） */
function _httpInit(method, headers, params, timeoutMs) {
  const init = { method, headers: headers || undefined };
  if (method === 'POST') {
    init.headers = { 'content-type': 'application/json', ...(headers || {}) };
    init.body = JSON.stringify(params ?? {});
  }
  init.signal = AbortSignal.timeout(timeoutMs);
  return init;
}

/** 发请求并断言 2xx；请求失败 / 非 2xx 抛 HttpAdapterError */
async function _sendAndCheck(doFetch, url, init) {
  let res;
  try {
    res = await doFetch(url, init);
  } catch (e) {
    throw new HttpAdapterError(
      `HTTP 请求失败 ${url}: ${e && e.message ? e.message : e}`,
      { url },
    );
  }
  if (!res || !(res.status >= 200 && res.status < 300)) {
    const status = res ? res.status : null;
    throw new HttpAdapterError(`HTTP ${status} ${url}`, { status, url });
  }
  return res;
}

/** 解析 JSON 响应体；非 JSON 抛 HttpAdapterError */
async function _parseJson(res, url) {
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new HttpAdapterError(
      `HTTP 响应非 JSON ${url}: ${String(text).slice(0, 200)}`,
      { status: res.status, url },
    );
  }
  return json;
}

/** pick 取行 + 数组形状断言 + map 逐行映射（原序保留）；非数组抛 HttpAdapterError */
function _pickRows(json, pick, map, url, status) {
  const rows = pick ? pick(json) : json;
  if (!Array.isArray(rows)) {
    throw new HttpAdapterError(
      `HTTP 响应结构非数组 ${url}: pick 返回 ${Array.isArray(rows) ? 'array' : typeof rows}`,
      { status, url },
    );
  }
  return map ? rows.map((r) => map(r)) : rows;
}

function createHttpAdapter(spec) {
  const doFetch = _httpFetchImpl(spec);
  const {
    baseUrl,
    method = 'GET',
    headers = null,
    path: pathFn = null,
    pick = null,
    map = null,
    timeoutMs,
  } = spec;
  const timeout = _resolveTimeoutMs(timeoutMs);

  async function fetchDocs(params = {}) {
    const url = pathFn ? pathFn(params) : baseUrl;
    const init = _httpInit(method, headers, params, timeout);
    const res = await _sendAndCheck(doFetch, url, init);
    const json = await _parseJson(res, url);
    return _pickRows(json, pick, map, url, res.status);
  }

  return { fetch: fetchDocs };
}

module.exports = { createHttpAdapter, HttpAdapterError };
