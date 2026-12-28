export class ApiError extends Error {
	constructor(message: string, public status: number, public details: unknown) {
		super(message);
	}
}

export const sessionPath = '/api/dashboard/session';
let sessionGeneration = 0;

export function beginSession() {
	sessionGeneration++;
}

async function request(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) {
	const generation = sessionGeneration;
	const res = await fetch(path, {
		method, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
		headers: {
			'X-Toro-Dashboard': '1',
			...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
			...headers
		},
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	if (!res.ok) {
		// A delayed failure from a previous sign-in cannot expire the current session.
		if (res.status === 401 && path !== sessionPath && generation === sessionGeneration) {
			window.dispatchEvent(new Event('toro:expired'));
		}
		const payload = await res.json().catch(() => ({}));
		const message = res.status === 404 && payload.message?.includes('not found')
			? 'This feature is unavailable on this server.'
			: payload.message || payload.error || res.statusText;
		throw new ApiError(String(message), res.status, payload);
	}
	return res;
}

export async function api<T>(path: string, method?: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
	const res = await request(path, method, body, headers);
	const text = await res.text();
	return (text ? JSON.parse(text) : undefined) as T;
}

export const apiBlob = (path: string) => request(path).then(res => res.blob());
export const href = (section: string, id?: string) => '#/' + section + (id ? '/' + encodeURIComponent(id) : '');
export function go(section: string, id?: string) {
	window.location.hash = href(section, id);
}
export const message = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong.';
export const humanize = (value: string) => value.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
export function date(value: string | number | undefined | null) {
	if (!value) return '—';
	return new Date(value).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
