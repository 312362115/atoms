export type DiagnosticLevel='debug'|'info'|'log'|'warn'|'error';
export type DiagnosticSource='console'|'exception'|'rejection'|'resource'|'runtime'|'compile'|'check';
export type DiagnosticEntry={level:DiagnosticLevel;source:DiagnosticSource;message:string;line?:number;column?:number};
export type DiagnosticStage='compile'|'startup'|'interaction'|'appearance'|'runtime';
export type DiagnosticReport={path:string;stage:DiagnosticStage;entries:DiagnosticEntry[]};
export const diagnosticLevels: readonly DiagnosticLevel[];
export function redactDiagnostic(value:unknown,limit?:number):string;
export function diagnosticEntry(value:unknown):DiagnosticEntry|null;
export function diagnosticEntries(value:unknown,limit?:number):DiagnosticEntry[];
