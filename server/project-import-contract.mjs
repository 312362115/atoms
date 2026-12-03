import {MAX_BUILD_WIRE_BYTES,MAX_WORKSPACE_BYTES} from './workspace-contract.mjs';
import {MAX_VISUAL_ASSET_BYTES,MAX_VISUAL_ASSET_WIRE_BYTES} from './visual-assets.mjs';

export const MAX_SOURCE_IMPORT_BYTES=24*1024*1024;
export const MAX_PROJECT_IMPORT_BYTES=48*1024*1024;
export const MAX_PROJECT_IMPORT_INFLATED_BYTES=MAX_BUILD_WIRE_BYTES+MAX_WORKSPACE_BYTES+MAX_VISUAL_ASSET_BYTES+MAX_VISUAL_ASSET_WIRE_BYTES+2*1024*1024;
export const MAX_PROJECT_IMPORT_WIRE_BYTES=4*Math.ceil(MAX_PROJECT_IMPORT_BYTES/3)+1024;
export const MAX_PROJECT_IMPORT_RESULT_BYTES=MAX_WORKSPACE_BYTES+MAX_VISUAL_ASSET_WIRE_BYTES+192*1024;
export const projectImportDraftMinutes=15;
export const projectBundleFormat='atoms-project-export-v1';
export const projectKinds=new Set(['static','data','budget']);
