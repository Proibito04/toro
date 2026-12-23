import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const target = process.env.TORO_DEV_API || 'http://127.0.0.1:3456';
export default defineConfig({
	server: {
		proxy: {
			'^/(api/|accessi/|attivita/|health$|openapi\\.json$)': { target, ws: true }
		}
	},
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				runes: ({ filename }) => filename.includes('node_modules') ? undefined : true
			},
			adapter: adapter(),
			csp: { mode: 'hash', directives: { 'script-src': ['self'], 'object-src': ['none'] } }
		})
	]
});
