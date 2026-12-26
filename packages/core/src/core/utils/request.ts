import { $ } from '../../utils/common';

const RESPONSE_SIZE_ERROR = '响应内容超过大小限制';

function assertResponseTextSize(text: string, maxBytes?: number): void {
	if (maxBytes !== undefined && new TextEncoder().encode(text).byteLength > maxBytes) {
		throw new Error(RESPONSE_SIZE_ERROR);
	}
}

/** fetch 按响应头或流式累计字节执行限制，超限后取消读取，避免先完整消费再解析。 */
async function readResponseText(response: any, maxBytes?: number): Promise<string> {
	if (maxBytes === undefined) return response.text();
	const contentLength = Number(response.headers?.get?.('content-length'));
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		response.body?.cancel?.();
		response.body?.destroy?.();
		throw new Error(RESPONSE_SIZE_ERROR);
	}

	const decoder = new TextDecoder();
	let total = 0;
	let text = '';
	const append = (chunk: unknown) => {
		const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
		if (!bytes || typeof (bytes as any).byteLength !== 'number') throw new Error('响应数据格式无效');
		total += (bytes as any).byteLength;
		if (total > maxBytes) throw new Error(RESPONSE_SIZE_ERROR);
		text += decoder.decode(bytes as any, { stream: true });
	};

	const body = response.body;
	if (body && typeof body.getReader === 'function') {
		const reader = body.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				append(value);
			}
		} catch (error) {
			await reader.cancel().catch(() => undefined);
			throw error;
		} finally {
			reader.releaseLock?.();
		}
		return text + decoder.decode();
	}
	if (body && typeof body[Symbol.asyncIterator] === 'function') {
		try {
			for await (const chunk of body) append(chunk);
		} catch (error) {
			body.destroy?.();
			throw error;
		}
		return text + decoder.decode();
	}

	const buffer = await response.arrayBuffer();
	if (buffer.byteLength > maxBytes) throw new Error(RESPONSE_SIZE_ERROR);
	return decoder.decode(buffer);
}

/**
 * 发起请求
 * @param url 请求地址
 * @param opts 请求参数
 */
export function request<T extends 'json' | 'text'>(
	url: string,
	opts: {
		type: 'fetch' | 'GM_xmlhttpRequest';
		method?: 'get' | 'post' | 'head';
		responseType?: T;
		headers?: Record<string, string>;
		data?: Record<string, any>;
		/** Abort the in-flight request when a sequential bank reaches its time limit. */
		timeoutMs?: number;
		maxResponseBytes?: number;
		signal?: AbortSignal;
		/**
		 * 状态探测场景：收到任何 HTTP 状态码都不 reject，
		 * 统一 resolve `{ status: number, responseText: string }`（仅网络错误才 reject）。
		 * 不传时保持原行为（GM 分支仅 200 resolve，fetch 分支不校验状态码）。
		 */
		anyStatus?: boolean;
	}
): Promise<T extends 'json' ? any : string> {
	return new Promise((resolve, reject) => {
		let abort: (() => void) | undefined;
		const timer =
			opts.timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						fail(new Error('题库请求超时，请检查网络或重试。'));
						abortRequest();
				  }, opts.timeoutMs);
		const cleanup = () => {
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
		};
		const complete: typeof resolve = (value) => {
			cleanup();
			resolve(value);
		};
		const fail: typeof reject = (error) => {
			cleanup();
			reject(error);
		};
		const abortRequest = () => {
			try {
				abort?.();
			} catch {
				// A missing abort implementation must not keep the caller waiting.
			}
		};
		const onAbort = () => {
			fail(new Error('题库请求已取消'));
			abortRequest();
		};
		if (opts.signal?.aborted) {
			onAbort();
			return;
		}
		opts.signal?.addEventListener('abort', onAbort, { once: true });
		try {
			/** 默认参数 */
			const { responseType = 'json', method = 'get', type = 'fetch', data = {}, headers = {} } = opts || {};
			/** 环境变量 */
			const env = $.isInBrowser() ? 'browser' : 'node';

			/** 如果是跨域模式并且是浏览器环境 */
			if (type === 'GM_xmlhttpRequest' && env === 'browser') {
				if (typeof GM_xmlhttpRequest !== 'undefined') {
					const contentType = headers['Content-Type'] || headers['content-type'];
					const requestData =
						contentType === 'application/x-www-form-urlencoded'
							? new URLSearchParams(data).toString()
							: Object.keys(data).length
							? JSON.stringify(data)
							: undefined;
					// eslint-disable-next-line no-undef
					const pending = GM_xmlhttpRequest({
						url,
						method: method.toUpperCase() as 'GET' | 'HEAD' | 'POST',
						data: requestData,
						headers: Object.keys(headers).length ? headers : undefined,
						responseType:
							opts.maxResponseBytes !== undefined ? undefined : responseType === 'json' ? 'json' : undefined,
						timeout: opts.timeoutMs,
						ontimeout: () => fail(new Error('题库请求超时，请检查网络或重试。')),
						onload: (response) => {
							try {
								assertResponseTextSize(response.responseText || '', opts.maxResponseBytes);
							} catch (error) {
								fail(error);
								return;
							}
							if (opts.anyStatus) {
								complete({
									status: response.status,
									responseText: response.responseText || '',
									finalUrl: response.finalUrl || url
								} as any);
								return;
							}
							if (response.status === 200) {
								if (responseType === 'json') {
									try {
										complete(JSON.parse(response.responseText));
									} catch (error) {
										fail(error);
									}
								} else {
									complete(response.responseText || '');
								}
							} else {
								fail(response.responseText);
							}
						},
						onerror: (err) => {
							console.error('GM_xmlhttpRequest error', err);
							fail(err);
						}
					});
					abort = () => pending?.abort?.();
					if (opts.signal?.aborted) abortRequest();
				} else {
					fail(new Error('GM_xmlhttpRequest is not defined'));
				}
			} else {
				const fet: typeof fetch = env === 'node' ? require('node-fetch').default : fetch;
				const controller = opts.timeoutMs === undefined && !opts.signal ? undefined : new AbortController();
				if (controller) abort = () => controller.abort();

				fet(url, {
					body: method === 'post' ? JSON.stringify(data) : undefined,
					method,
					headers,
					signal: controller?.signal
				})
					.then(async (response) => {
						if (!opts.anyStatus && opts.timeoutMs !== undefined && !response.ok)
							throw new Error('题库请求失败（HTTP ' + response.status + '）');
						if (!opts.anyStatus && opts.maxResponseBytes === undefined) {
							complete(await (responseType === 'json' ? response.json() : response.text()));
							return;
						}
						const text = await readResponseText(response, opts.maxResponseBytes);
						complete(
							opts.anyStatus
								? ({ status: response.status, responseText: text, finalUrl: response.url || url } as any)
								: responseType === 'json'
								? JSON.parse(text)
								: text
						);
					})
					.catch((error) => {
						fail(new Error(error));
					});
			}
		} catch (error) {
			fail(error);
		}
	});
}
