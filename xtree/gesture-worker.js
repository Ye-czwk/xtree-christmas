/* gesture-worker.js — MediaPipe HandLandmarker（classic bundle，Worker 专用）
 * 消息协议（照搬测试版）：
 *   主线程 → Worker: { type:'init', modelUrl } / { type:'frame', bitmap, ts }
 *   Worker → 主线程: { type:'ready' } / { type:'error', message }
 *                     { type:'result', landmarks: [{x,y,z}×21] | null }
 *                     { type:'detectError', message }
 * 文档 §9 的坑：Worker 里不能用 ESM bundle（importScripts 不支持），
 * 所以这里用 CommonJS 版 vision_bundle_cjs.js + module/exports shim。
 * 模型/wasm 全部本地文件，禁 CDN。delegate 用 CPU（GPU 在 X5 不稳定）。 */
var module = { exports: {} };
var exports = module.exports;
importScripts('./vendor/tasks-vision/vision_bundle_cjs.js');
var MPV = module.exports;

var landmarker = null;
var lastTs = 0;

self.onmessage = async function (e) {
  var msg = e.data || {};
  try {
    if (msg.type === 'init') {
      var files = await MPV.FilesetResolver.forVisionTasks('./vendor/tasks-vision/wasm');
      landmarker = await MPV.HandLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: msg.modelUrl, delegate: 'CPU' },
        runningMode: 'VIDEO',
        numHands: 1,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5
      });
      self.postMessage({ type: 'ready' });
    } else if (msg.type === 'frame' && landmarker) {
      var ts = msg.ts;
      if (!(ts > lastTs)) ts = lastTs + 1;   // detectForVideo 要求时间戳严格递增
      lastTs = ts;
      var res = landmarker.detectForVideo(msg.bitmap, ts);
      if (msg.bitmap && msg.bitmap.close) msg.bitmap.close();
      var lms = (res.landmarks && res.landmarks[0]) || null;
      self.postMessage({ type: 'result', landmarks: lms });
    } else if (msg.type === 'frame') {
      // 模型尚未就绪却收到帧：丢弃，别让主线程忙标记卡死
      if (msg.bitmap && msg.bitmap.close) msg.bitmap.close();
      self.postMessage({ type: 'result', landmarks: null });
    }
  } catch (err) {
    if (msg.bitmap && msg.bitmap.close) { try { msg.bitmap.close(); } catch (e2) {} }
    var text = String((err && err.message) || err);
    self.postMessage({ type: 'detectError', message: text });
    if (msg.type === 'init') self.postMessage({ type: 'error', message: text });
  }
};
