export const MAX_ATTACHMENT_BYTES=6*1024*1024;
export const MAX_ATTACHMENT_WIRE_BYTES=4*Math.ceil(MAX_ATTACHMENT_BYTES/3)+1024;
export const MAX_EXTRACT_WIRE_BYTES=MAX_ATTACHMENT_WIRE_BYTES+512000;
export const MAX_EXTRACTED_CHARACTERS=64000;
export const MAX_FOLDER_FILES=24;
export const ATTACHMENT_FOLDER_TYPE='application/vnd.atoms.reference-folder';
export const ATTACHMENT_DOCUMENT_TYPES=Object.freeze({
  pdf:'application/pdf',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
});

export function folderPath(path){
  return typeof path==='string'&&path.length>0&&path.length<=300&&path===path.normalize('NFC')&&
    path.split('/').length<=8&&path.split('/').every(part=>part.length>0&&part.length<=100&&!part.startsWith('.')&&
      !/[\\:\u0000-\u001f\u007f]/.test(part));
}
