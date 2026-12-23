import { Activity, Bell, BookOpen, Boxes, Brain, CalendarCheck, CalendarDays, CheckCheck, CodeXml, ContactRound, FolderGit2,
	Goal, HeartPulse, LayoutDashboard, Mail, MessageCircle, MessagesSquare, MonitorPlay, NotebookPen,
	PanelsTopLeft, Settings2, Workflow, Wrench } from '@lucide/svelte';
export const groups = [
	{ label: 'Workspace', pages: [
		['overview', 'Overview', LayoutDashboard], ['chat', 'Chat with Toro', MessageCircle],
		['approvals', 'Approvals', CheckCheck], ['alerts', 'Alerts', Bell]
	]},
	{ label: 'Automation', pages: [
		['runs', 'Activity', Activity], ['tasks', 'Browser tasks', MonitorPlay],
		['automations', 'Automations', Workflow], ['procedures', 'Procedures', BookOpen]
	]},
	{ label: 'Personal', pages: [
		['calendar', 'Calendar', CalendarDays], ['contacts', 'Contacts', ContactRound],
		['garmin', 'Garmin', HeartPulse],
		['reminders', 'Reminders', CalendarCheck], ['notes', 'Notes', NotebookPen], ['goals', 'Goals', Goal],
		['memories', 'Memory', Brain], ['email', 'Email', Mail], ['conversations', 'Conversations', MessagesSquare]
	]},
	{ label: 'Development', pages: [
		['projects', 'Projects', FolderGit2], ['codex', 'Codex', CodeXml], ['t3', 'T3 Code', PanelsTopLeft],
		['tools', 'Tool library', Wrench]
	]},
	{ label: 'System', pages: [['integrations', 'Integrations', Boxes], ['settings', 'Settings', Settings2]] }
] as const;
export type Section = typeof groups[number]['pages'][number][0];
export const pages = groups.flatMap(g => g.pages.map(([id,label,icon]) => ({id,label,icon,group:g.label})));
