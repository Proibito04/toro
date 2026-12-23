export type Project = {
	id: string; slug: string; name: string; rootPath: string; description: string;
	defaultSandbox: string; defaultWorktree: boolean;
};

export const sandboxes = ['read-only', 'workspace-write', 'danger-full-access'];
export const projectChoices = (projects: Project[]) => projects.map(p => ({ label: p.name, value: p.slug }));
export const value = (form: FormData, key: string) => String(form.get(key) || '').trim();
