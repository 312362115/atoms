export const draftStorageKey='atoms-workbench-drafts-v1';

export function clearComposerDrafts(){
  try{sessionStorage.removeItem(draftStorageKey);}catch{/* Browser storage is optional. */}
}
