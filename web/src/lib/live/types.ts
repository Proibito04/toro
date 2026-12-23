import type { Run } from '../data.svelte.js';
export type Movement = { action:'tap'|'move'; x:number; y:number } | { action:'scroll'; dy:number };
export type ScreenMode = 'login'|'task'|'teach'|'control'|'watch';
type Choice = {ref:string; name:string; action:string};
export type Demo = {
	phase:'ready'|'paused'|'recording'|'executing'|'review'; revision:string;
	steps:string[]; choices:Choice[]; selected?:Choice; missed?:boolean;
};
export interface Detail extends Run {
	summary:string; attempts:number; elapsedMs:number;
	activity:{reason?:string; advice?:string; next?:{label:string}; question?:string};
	timeline:{seq:number; text:string; at:string; actor:string; outcome?:string}[];
	budget: {items:{label:string;used:number|null;limit:number|null}[]} | 'unknown' | null;
	sessions:{id:string;origin:string;phase:string;tabs:{id:string;origin?:string;label?:string;acting:boolean}[]}[];
}
export interface Login {runId:string; origin:string; maskedAccount:string; job:string}
export interface Handoff {revision:number; screen?:{origin:string}; pending?:{question:string;kind:string;actions:string[]}}
