export const ATTACHMENT_VIDEO_TYPE='video/webm';
export const MAX_VIDEO_UPLOAD_BYTES=20*1024*1024;
export const MAX_VIDEO_UPLOAD_WIRE_BYTES=4*Math.ceil(MAX_VIDEO_UPLOAD_BYTES/3)+1024;
export const MAX_VIDEO_BYTES=6*1024*1024;
export const MAX_VIDEO_RESULT_WIRE_BYTES=4*Math.ceil(MAX_VIDEO_BYTES/3)+1024;
export const MAX_VIDEO_SECONDS=30;
export const MAX_VIDEO_WIDTH=854;
export const MAX_VIDEO_HEIGHT=480;

export function webmHeader(bytes){
  return bytes.length>=32&&bytes.readUInt32BE(0)===0x1a45dfa3&&bytes.subarray(4,64).includes(Buffer.from([0x42,0x82,0x84,0x77,0x65,0x62,0x6d]));
}
