/** Public surface of the opt-in Manifest async task compat layer. */

export { getAudioTaskResponse, toAudioTaskObject, wrapAudioPost } from "./audio";
export type { AudioTaskObject, GetAudioTaskParams, WrapAudioPostParams } from "./audio";
export {
  handleVideoTaskGet,
  mapFalStatus,
  normalizeVideoError,
  toVideoObject,
  wrapVideoPost,
} from "./video";
export type { HandleVideoTaskGetParams, VideoObject, VideoStatus, WrapVideoPostParams } from "./video";
export {
  extractAudioResult,
  formatAudioResult,
  isAudioResponseFormat,
  subtitles,
} from "./formats";
export type { AudioResponseFormat, AudioResult, AudioSegment } from "./formats";
export { isAsyncTaskTrigger, resolveTaskOwner } from "./owner";
export { asyncTaskFlags } from "./config";
