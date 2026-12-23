import { api } from '#lib/api.js';

export async function tool<T>(name: string, args: unknown = {}): Promise<T> {
	try {
		const response = await api<{data: T}>('/api/tools/' + name, 'POST', args);
		return response.data;
	} catch (error) {
		if (error instanceof Error && error.message.startsWith('Unknown tool')) {
			if (name === 'get_contact_messages') throw new Error('Contact message history is unavailable on this server.');
			const service = name.includes('calendar') ? 'CalDAV calendar' : 'CardDAV address book';
			throw new Error('This feature requires a configured ' + service + ' on the Toro server.');
		}
		throw error;
	}
}
