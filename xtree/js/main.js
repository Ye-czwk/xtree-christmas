/* ============================================================
 * 圣诞树互动网站 · 初版
 * Three.js r160 / 原生 JS / 纯静态
 *
 * 性能铁律（见需求 §7）：
 *   1. 针叶粒子 = 1 个 THREE.Points，CPU 每帧只更新 uniform
 *   2. 形态切换在顶点着色器里 mix()，不上传 buffer
 *   3. gl_PointSize 上限 8px
 * ============================================================ */

import * as THREE from '../vendor/three.module.min.js?v=59';

/* ------------------------------------------------------------
 * 0. 全局兜底：任何未捕获错误显示诊断横幅（微信 X5 等内核
 *    首帧渲染可能抛异常，boot 中断会导致照片散落/树不渲染，
 *    必须把错误亮出来而不是黑屏无声）。最顶行安装，覆盖后续所有代码。
 * ---------------------------------------------------------- */
function showFatal(msg) {
  let el = document.getElementById('fatalBar');
  if (!el) {
    el = document.createElement('div');
    el.id = 'fatalBar';
    el.style.cssText = 'position:fixed;left:8px;right:8px;bottom:10vh;z-index:9999;' +
      'background:rgba(140,20,20,.92);color:#fff;padding:10px 14px;border-radius:10px;' +
      'font:12px/1.6 monospace;white-space:pre-wrap;word-break:break-all;pointer-events:auto;';
    el.addEventListener('click', () => el.remove());
    (document.body || document.documentElement).appendChild(el);
  }
  el.textContent = '⚠ ' + msg;
}
window.addEventListener('error', e => {
  if (e.message) showFatal((e.filename ? e.filename.split('/').pop() + ': ' : '') + e.message);
});
window.addEventListener('unhandledrejection', e => {
  showFatal('Promise: ' + String(e.reason && e.reason.message || e.reason).slice(0, 200));
});

/* ------------------------------------------------------------
 * 0. 可配置项（子树扩展：改这里就行）
 * ---------------------------------------------------------- */
const CONFIG = {
  treeName: '我的圣诞树',
  posterTitle: '来这棵圣诞树 / 挂上你的祝福吧',
  shareUrl: 'https://xtree-gesture.app.workbuddy.host/?sharecode=DZQC7TSGRS',   // 独立应用链接（无 iframe 外壳，摄像头/手势可用；库页 iframe 内拿不到摄像头）
  gestureEnabled: true,    // MediaPipe 手势：模型/wasm 已本地化（vendor/tasks-vision + assets）
};

/* 树的结构参数：粒子总数 ≈ layers × branches × perTuft（perTuft 按枝长自适应），
 * 18 层 × 14 枝 × ≈420 上限，实际总量约 10 万 */
const TREE = {
  topY: 7.30,
  baseY: 1.16,
  baseRadius: 2.55,
  layers: 18,        // 层数太多会糊成一片，18 层刚好露出枝层
  branches: 14,      // 参考展示板：每层 12 枝，这里略多让裙边更碎
  needles: 420,      // 每枝粒子数上限（按枝长缩放，实际总量约 10 万）
};

const CAM = {
  fov: 45, height: 3.80, distTree: 14, distCloud: 12.4,
  xBias: -0.10, yBias: -0.050,          // 树形态：树在画面 55% 的构图偏移
  xBiasCloud: -0.02, yBiasCloud: -0.01, // 云形态：收回近中央（云球大，偏太多会出画）
};
const INTRO_DUR = 7.8;

/* ------------------------------------------------------------
 * 1. 工具
 * ---------------------------------------------------------- */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const easeInOutCubic = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
const easeOutBack = t => { const c = 1.70158; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); };
const damp = (cur, target, lambda, dt) => lerp(cur, target, 1 - Math.exp(-lambda * dt));
const shuffle = arr => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };

const $ = id => document.getElementById(id);

// 海报要把 CSS 背景层一起合成进去（GL canvas 是透明的）
const bgImage = new Image();
bgImage.src = 'assets/bg-night.jpg?v=69';
let bgReady = false;
bgImage.onload = () => { bgReady = true; };
const frameEl = $('frame');
const canvas = $('gl');
const bgEl = $('bg');
const backdropEl = $('backdrop');

/* ------------------------------------------------------------
 * 2. 渲染器 / 场景 / 相机
 * ---------------------------------------------------------- */
/* THREE r160+ 只支持 WebGL2；不支持时构造函数直接 throw。
 * 必须兜住，否则整个模块死掉 → 树不渲染、照片散落画布原点。 */
let renderer;
try {
  renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,             // §7.6
    alpha: true,
    preserveDrawingBuffer: true,  // 海报需要 canvas.toDataURL
    powerPreference: 'high-performance',
  });
} catch (err) {
  const inWechat = /MicroMessenger/i.test(navigator.userAgent);
  showFatal('WebGL 初始化失败：' + err.message +
    (inWechat ? '\n微信内置浏览器兼容性差，请点右上角 ··· → 在系统浏览器打开' : '\n请换 Chrome/Edge 等现代浏览器'));
  throw err;   // 没有渲染器无法继续，但错误原因已亮给用户
}
renderer.setClearColor(0x000000, 0);
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));   // v79: 1.5→2，手机高DPI屏粒子更细腻（星云形态马赛克感根因就是缓冲分辨率不足）

const scene = new THREE.Scene();
scene.fog = null;               // §7.6 关雾，否则发灰

// 挂件/礼物是实体网格，需要真实光照才有球感和高光（树叶是点云，自带假光）
const keyLight = new THREE.DirectionalLight(0xfff4dc, 2.6);
keyLight.position.set(-4.5, 7.5, 6.5);
const fillLight = new THREE.DirectionalLight(0x8fb6ff, 0.9);
fillLight.position.set(5, 2.5, -4);
scene.add(keyLight, fillLight);
scene.add(new THREE.AmbientLight(0x2a3350, 1.1));

const camera = new THREE.PerspectiveCamera(CAM.fov, 16 / 9, 0.1, 200);

const treeGroup = new THREE.Group();
scene.add(treeGroup);

// 手机上的 100vh 是「含地址栏的大视口」，微信/iOS 旋转后还可能不触发 resize，
// 所以尺寸一律用 visualViewport 实测，再用 JS 把 #frame 写成像素。
let lastVW = 0, lastVH = 0;

function viewportSize() {
  const vv = window.visualViewport;
  const w = Math.round((vv && vv.width) || document.documentElement.clientWidth || window.innerWidth);
  const h = Math.round((vv && vv.height) || document.documentElement.clientHeight || window.innerHeight);
  return { w, h };
}

function fit() {
  const { w, h } = viewportSize();
  if (!w || !h) return;
  if (w === lastVW && h === lastVH) return;
  lastVW = w; lastVH = h;

  // 竖屏 → 侧显模式：不要求用户旋转手机，直接把 16:9 画面转 90° 铺满物理屏幕
  const fl = h > w;
  const effW = fl ? h : w, effH = fl ? w : h;
  const ratio = 16 / 9;
  let fw = effW, fh = Math.round(effW / ratio);
  if (fh > effH) { fh = effH; fw = Math.round(fh * ratio); }
  frameEl.style.width = fw + 'px';
  frameEl.style.height = fh + 'px';

  applyForcedLayout(w, h, fw, fh);
  layout();
  sizePhotos();
  checkOrientation();
}

/* ---- 侧显模式（竖屏伪装横屏）----
 * 几何：#frame 逻辑尺寸 fw×fh，transform-origin 0 0 转 90° 后平移居中。
 * 元素内坐标 (x,y) → 物理 (left−y, top+x)，逆映射 mapPoint 供触摸用。
 * 全屏弹层（上传/海报）逻辑尺寸取物理宽高互换，同样转 90° 铺满。
 * Android 上点击仍会尝试全屏锁横屏（tryLockLandscape），锁成功后物理视口
 * 变横屏，fl 自动解除；iOS 锁不了就一直侧显。 */
let flOn = false, flLeft = 0, flTop = 0;

function applyForcedLayout(w, h, fw, fh) {
  flOn = h > w;
  if (flOn) {
    flLeft = (w + fh) / 2;
    flTop = (h - fw) / 2;
    frameEl.style.position = 'absolute';
    frameEl.style.left = flLeft + 'px';
    frameEl.style.top = flTop + 'px';
    frameEl.style.right = 'auto';
    frameEl.style.bottom = 'auto';
    frameEl.style.transformOrigin = '0 0';
    frameEl.style.transform = 'rotate(90deg)';
    ['uploadSheet', 'posterSheet', 'deploySheet'].forEach(id => {
      const el = $(id);
      el.style.width = h + 'px';
      el.style.height = w + 'px';
      el.style.left = w + 'px';
      el.style.top = '0px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
      el.style.transformOrigin = '0 0';
      el.style.transform = 'rotate(90deg)';
    });
    document.body.classList.add('fl');
  } else {
    frameEl.style.position = '';
    frameEl.style.left = '';
    frameEl.style.top = '';
    frameEl.style.right = '';
    frameEl.style.bottom = '';
    frameEl.style.transformOrigin = '';
    frameEl.style.transform = '';
    ['uploadSheet', 'posterSheet', 'deploySheet'].forEach(id => {
      const el = $(id);
      el.style.width = '';
      el.style.height = '';
      el.style.left = '';
      el.style.top = '';
      el.style.right = '';
      el.style.bottom = '';
      el.style.transformOrigin = '';
      el.style.transform = '';
    });
    document.body.classList.remove('fl');
  }
}

// 物理屏幕坐标 → frame 逻辑坐标（侧显时做 90° 逆变换）
function mapPoint(px, py) {
  if (!flOn) return { x: px, y: py };
  return { x: py - flTop, y: flLeft - px };
}

// 取景偏移随形态插值：树偏右（构图），云收回中央。
// morph 每帧变，但用 epsilon 门控避免每帧重算投影矩阵。
let lastBiasX = NaN, lastBiasY = NaN;
function applyViewOffset(w, h) {
  const bx = lerp(CAM.xBias, CAM.xBiasCloud, S.morph);
  const by = lerp(CAM.yBias, CAM.yBiasCloud, S.morph);
  if (Math.abs(bx - lastBiasX) < 0.0005 && Math.abs(by - lastBiasY) < 0.0005) return;
  lastBiasX = bx; lastBiasY = by;
  camera.setViewOffset(w, h, w * bx, h * by, w, h);
  camera.updateProjectionMatrix();
  updateProjUniform();
}

function layout() {
  const w = frameEl.clientWidth || 1;
  const h = frameEl.clientHeight || 1;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  applyViewOffset(w, h);
}

function updateProjUniform() {
  const h = renderer.getDrawingBufferSize(new THREE.Vector2()).y;
  uniforms.uProj.value = h / (2 * Math.tan(THREE.MathUtils.degToRad(CAM.fov) / 2));
}

/* ------------------------------------------------------------
 * 3. 树叶粒子：18 层 × 14 枝的「枝簇」结构
 *    每根枝条是一把扇形针叶，越靠枝梢越散、越亮、越下垂，
 *    这样才有体积感；平均撒点只会得到一团雾。
 * ---------------------------------------------------------- */
const TAU = Math.PI * 2;

function radiusAtY(y) {
  const t = clamp((TREE.topY - y) / (TREE.topY - TREE.baseY), 0, 1);
  return 0.20 + TREE.baseRadius * Math.pow(t, 0.72);
}

const uniforms = {
  uTime: { value: 0 },
  uMorph: { value: 0 },
  uGrowth: { value: 0 },
  uProj: { value: 1000 },
  uBright: { value: 1.55 },
  uSizeMul: { value: 1 },
};

const VERT = /* glsl */`
  uniform float uTime, uMorph, uGrowth, uProj, uBright, uSizeMul;
  attribute vec3 aCloudPos;
  attribute vec3 aColor;
  attribute vec3 aCloudColor;
  attribute vec3 aSeed;
  varying vec3 vColor;
  varying float vAlpha;

  void main(){
    float d0 = aSeed.x;
    float appear = smoothstep(d0 * 0.74, min(1.0, d0 * 0.74 + 0.28), uGrowth);

    vec3 tp = position;
    float ang = aSeed.z * 6.28318;
    // 出生点在树顶那颗星附近，然后往下落到自己的位置 —— 是"从星里撒下来"，
    // 不是从四面八方往里汇聚。
    vec3 dir = normalize(vec3(sin(ang), 0.0, cos(ang)) + vec3(0.0001));
    vec3 start = vec3(0.0, 7.30, 0.0)
               + dir * (0.12 + 0.42 * fract(aSeed.z * 7.3))
               + vec3(0.0, 0.5 * fract(aSeed.z * 3.1), 0.0);
    vec3 p = mix(start, tp, appear);

    vec3 cp = aCloudPos;
    cp.x += sin(uTime * 0.55 + ang) * 0.07;
    cp.y += cos(uTime * 0.47 + ang * 1.7) * 0.07;
    cp.z += cos(uTime * 0.51 + ang) * 0.07;
    p = mix(p, cp, uMorph);

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;

    float size = (0.016 + 0.013 * aSeed.y) * uSizeMul * uProj / max(0.6, -mv.z);
    // 云形态点径放大 40%：点太小时彩色混进白点里读不出来（"太素"的另一半原因）
    gl_PointSize = clamp(size * (1.0 + 0.40 * uMorph), 0.0, 8.0) * appear;

    // 关键：一盏假的定向光。纯自发光的点云永远是平的，有了明暗才有体积。
    // 法线用"从树轴指向外"的径向方向近似（树是对称的圆锥，够用）。
    vec3 nrm = normalize(vec3(p.x, 0.0, p.z) + vec3(0.0, 0.02, 0.0));
    float ndl = dot(nrm, normalize(vec3(-0.52, 0.60, 0.61)));
    // 关键：云形态的配色本身是高亮度 HSL（L 0.5~0.6），uBright 1.55 再乘上去
    // 各通道全部削顶 → 彩色被洗成白点（"太素"的真因）。云形态要把补亮压到 0.72
    // 让色彩留在 0~1 区间；树形态的暗绿仍需要 1.55 抬亮。
    float shade = mix(0.40 + 0.85 * max(ndl, 0.0), 0.72, uMorph);
    // 再加一点由下往上的暖色补光，避免底部死黑
    float bounce = 0.18 * smoothstep(1.2, 0.0, p.y);
    // 闪烁（仅对开启 TWINKLE_AMP 的材质生效）：每粒子独立相位/频率，
    // 灯带像真串灯一样此起彼伏；树叶只留极轻微的呼吸感
    #ifdef TWINKLE_AMP
    float tw = 1.0 + TWINKLE_AMP * sin(uTime * (1.3 + aSeed.y * 2.1) + aSeed.x * 97.0);
    #else
    float tw = 1.0;
    #endif
    vec3 base = mix(aColor, aCloudColor, uMorph);
    vColor = base * uBright * shade * tw + vec3(0.05, 0.07, 0.03) * bounce;
    vAlpha = appear;
  }
`;

const FRAG = /* glsl */`
  // 精度由 THREE 注入（按设备能力对齐顶点/片元）。手写 precision/highp 会在
  // 片元不支持 highp 的手机 GPU（老 Adreno/Mali）上编译失败 → 整棵树消失
  uniform float uMorph;
  varying vec3 vColor;
  varying float vAlpha;

  void main(){
    vec2 d = gl_PointCoord - vec2(0.5);
    float r = length(d);
    if (r > 0.5) discard;
    float a = smoothstep(0.5, 0.02, r);
    // 云形态再把片元中心倍率压 18%：否则中心 1.3x 乘上去彩色通道削顶发白
    vec3 c = vColor * (0.55 + 0.75 * pow(a, 2.5)) * mix(1.0, 0.82, uMorph);
    c = pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
    gl_FragColor = vec4(c, a * vAlpha);
  }
`;

/* 统一的属性填充器：树形坐标 + 云坐标 + 颜色 + seed */
function makePacker(cap) {
  return {
    aTree: new Float32Array(cap * 3),
    aCloud: new Float32Array(cap * 3),
    aColor: new Float32Array(cap * 3),
    aCloudColor: new Float32Array(cap * 3),
    aSeed: new Float32Array(cap * 3),
    i: 0,
    cap,
  };
}

// 云形态的配色：金/青/珊瑚/紫/亮蓝白五色混纺。
// 亮度刻意压在 L0.44~0.52：后面还有 uBright1.55×shade0.72×片元中心1.3 的乘链，
// L 再高通道就削顶成白点（"太素"的真因是过曝洗白，不是颜色不够艳）
function cloudColorFor(col) {
  // 星云式三色：蓝白主体 + 青蓝深部 + 少量金点缀（v67 从五色收敛——珊瑚红/紫罗兰让云看着杂）
  // 亮度全部压在 L0.70 以下：uBright×shade×片元中心 ≈2x 的乘链会把高 L 削顶成白点（v50 教训）
  const r = Math.random();
  if (r < 0.10) col.setHSL(0.098, 0.88, 0.50 + Math.random() * 0.06);                 // 金点缀
  else if (r < 0.34) col.setHSL(0.515 - Math.random() * 0.025, 0.68, 0.44 + Math.random() * 0.10); // 青蓝深部
  else col.setHSL(0.555, 0.40 + Math.random() * 0.18, 0.52 + Math.random() * 0.16);   // 蓝白主体
  return col;
}

function packPoint(P, x, y, z, h, sa, l, cloudR) {
  if (P.i >= P.cap) return;
  const o = P.i * 3;
  P.aTree[o] = x; P.aTree[o + 1] = y; P.aTree[o + 2] = z;

  const phi = Math.random() * TAU;
  const ct = Math.random() * 2 - 1;
  const st = Math.sqrt(1 - ct * ct);
  const cr = cloudR * (0.55 + 0.45 * Math.pow(Math.random(), 0.6));
  P.aCloud[o] = Math.cos(phi) * st * cr;
  P.aCloud[o + 1] = ct * cr * 0.92 + 3.35;
  P.aCloud[o + 2] = Math.sin(phi) * st * cr * 0.85;

  const col = packPoint._c || (packPoint._c = new THREE.Color());
  col.setHSL(h, sa, l);
  P.aColor[o] = col.r; P.aColor[o + 1] = col.g; P.aColor[o + 2] = col.b;

  cloudColorFor(col);
  P.aCloudColor[o] = col.r; P.aCloudColor[o + 1] = col.g; P.aCloudColor[o + 2] = col.b;

  const span = TREE.topY - TREE.baseY;
  P.aSeed[o] = clamp(1 - (y - TREE.baseY) / span, 0, 1);
  P.aSeed[o + 1] = Math.random();
  P.aSeed[o + 2] = Math.random();
  P.i++;
}

function toGeometry(P, count) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(P.aTree, 3));
  geo.setAttribute('aCloudPos', new THREE.BufferAttribute(P.aCloud, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(P.aColor, 3));
  geo.setAttribute('aCloudColor', new THREE.BufferAttribute(P.aCloudColor, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(P.aSeed, 3));
  geo.setDrawRange(0, count);
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 3.2, 0), 14);
  return geo;
}

function foliageMaterial(sizeMul, additive, twinkle) {
  const u = Object.assign({}, uniforms);
  u.uSizeMul = { value: sizeMul };
  const mat = new THREE.ShaderMaterial({
    uniforms: u,
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: true,
    depthWrite: additive !== true,   // 不透明面片才写深度，换来正确的遮挡和明暗
    depthTest: true,
    blending: additive === true ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  if (twinkle) mat.defines = { TWINKLE_AMP: twinkle.toFixed(3) };
  return mat;
}

/* ---- 树冠 ---- */
function buildFoliage() {
  const span = TREE.topY - TREE.baseY;
  const P = makePacker(TREE.layers * TREE.branches * TREE.needles);

  for (let L = 0; L < TREE.layers; L++) {
    const tL = L / (TREE.layers - 1);              // 0 顶 / 1 底
    const layerY = TREE.topY - tL * span;
    const maxR = radiusAtY(layerY);

    for (let b = 0; b < TREE.branches; b++) {
      const az = (b / TREE.branches) * TAU + L * 0.33;
      const len = maxR * (0.86 + Math.random() * 0.14);

      // 枝长越短，粒子越少 —— 否则顶部会在几平方厘米里堆几百个点，again 过曝
      // 关键：沿枝的"线密度"和"绒簇间距"都要固定。
      // 固定簇数会让长枝变成一串断珠（底部稀、顶部糊），所以簇数随枝长走。
      const tufts = Math.max(3, Math.min(14, Math.round(len * 5.2)));
      const perTuft = Math.max(7, Math.round((186 * len) / tufts));   // 全树合计 ≈10 万点，宁少勿卡

      const ca = Math.cos(az), sa = Math.sin(az);
      const cn = Math.cos(az + Math.PI / 2), sn = Math.sin(az + Math.PI / 2);
      // 内圈留洞，但洞的半径绝不能超过枝长本身 —— 顶层枝长只有 0.2，
      // 洞还留 0.26 的话 r 会随 u 反向收缩，几百个点堆成一根等粗的圆柱。
      const hole = Math.min(Math.max(0.09, 0.26 * (1 - tL * 0.5)), len * 0.42);

      // 沿枝条摆 6~8 团"绒簇"：每团是一小片椭圆散点。
      // 这样枝梢是成团的、边缘是锯齿的；均匀撒点只会得到一张均匀的绒布。
      for (let sIdx = 0; sIdx < tufts; sIdx++) {
        const u = (sIdx + 0.5) / tufts;
        const r = hole + (len - hole) * u;
        const droop = 0.34 * u * u + 0.02 * u;             // 枝梢下垂 → 形成裙边
        const cx = ca * r, cz = sa * r, cy = layerY - droop;
        const spread = 0.062 + 0.132 * u;   // 摊开一点，看着蓬松

        for (let k = 0; k < perTuft; k++) {
          const a2 = Math.random() * TAU;
          const rr = Math.sqrt(Math.random()) * spread;
          const lx = Math.cos(a2) * rr * 1.3;              // 横向比纵向宽
          const lz = Math.sin(a2) * rr * 0.55;
          const ly = Math.sin(a2) * rr * 0.42;

          const x = cx + cn * lx + ca * lz;
          const z = cz + sn * lx + sa * lz;
          const y = cy + ly;

          const topness = clamp(ly / (spread * 0.42) * 0.5 + 0.5, 0, 1);
          const lit = 0.34 + 0.92 * smoothstep(0.25, 0.92, topness) + 0.35 * u;
          // 高度渐变：底部偏冷的深绿（真实松树的内膛暗部）→ 顶部偏暖的亮绿（受光面）
          const tH = clamp((y - TREE.baseY) / span, 0, 1);

          const q = Math.random();
          // 挂霜概率随枝梢 (u→1) 增大：裙边外缘带一层"积雪"，树形立刻立体
          const frostP = 0.085 + 0.10 * u * u;
          if (q < 0.045) {
            packPoint(P, x, y, z, 0.108, 0.88, 0.60, 6.1);
          } else if (q < 0.045 + frostP) {
            packPoint(P, x, y, z, 0.56, 0.10, 0.62 + Math.random() * 0.20, 6.1);
          } else {
            const hue = 0.340 + 0.045 * tH + Math.random() * 0.028;
            const sat = 0.58 + 0.20 * tH + Math.random() * 0.10;
            const lig = clamp((0.175 + 0.235 * u) * lit * (0.80 + 0.34 * tH), 0.065, 0.66);
            packPoint(P, x, y, z, hue, sat, lig, 6.1);
          }
        }
      }
    }
  }
  return { geo: toGeometry(P, P.i), count: P.i };
}

/* ---- 金色螺旋灯带（参考展示板的 3.85 圈） ---- */
function buildGarland() {
  const N = 6200;
  const turns = 3.85;
  const span = TREE.topY - TREE.baseY;
  const P = makePacker(N);

  for (let i = 0; i < N; i++) {
    const t = i / (N - 1);
    const y = TREE.baseY + 0.12 + t * (span - 0.30);
    const r = radiusAtY(y + 0.42) * 0.99;
    const ang = t * turns * TAU + 0.9;
    const jx = (Math.random() - 0.5) * 0.05;
    const jy = (Math.random() - 0.5) * 0.055;
    const jz = (Math.random() - 0.5) * 0.05;
    // 串灯质感：30% 白炽灯芯（高亮低饱和）+ 70% 金色光晕，比单一金色更接近真灯串
    const lamp = Math.random();
    packPoint(
      P,
      Math.cos(ang) * r + jx,
      y + jy,
      Math.sin(ang) * r + jz,
      0.105 + Math.random() * 0.02,
      lamp < 0.30 ? 0.30 + Math.random() * 0.15 : 0.88 + Math.random() * 0.10,
      lamp < 0.30 ? 0.78 + Math.random() * 0.14 : 0.42 + Math.random() * 0.20,
      6.1
    );
  }
  return { geo: toGeometry(P, P.i), count: P.i };
}

/* ---- 飘雪：一场永远在下的小雪，纯 GPU 计算，不占 CPU ---- */
function buildSnow() {
  const N = 1100;
  const pos = new Float32Array(N * 3);
  const seed = new Float32Array(N * 3);
  const col = new Float32Array(N * 3);
  const c = new THREE.Color();
  for (let i = 0; i < N; i++) {
    const o = i * 3;
    pos[o] = (Math.random() - 0.5) * 17;
    pos[o + 1] = Math.random() * 11;
    pos[o + 2] = (Math.random() - 0.5) * 8;
    seed[o] = Math.random();          // 尺寸
    seed[o + 1] = Math.random();      // 下落速度
    seed[o + 2] = Math.random();      // 摆动相位
    c.setHSL(0.58, 0.25, 0.72 + Math.random() * 0.2);
    col[o] = c.r; col[o + 1] = c.g; col[o + 2] = c.b;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 5, 0), 14);
  return geo;
}

const SNOW_MAT = new THREE.ShaderMaterial({
  uniforms: { uTime: uniforms.uTime, uProj: uniforms.uProj },
  vertexShader: /* glsl */`
    uniform float uTime, uProj;
    attribute vec3 aSeed;
    attribute vec3 aColor;
    varying vec3 vColor;
    varying float vAlpha;
    void main(){
      float speed = 0.32 + aSeed.y * 0.75;
      float y = mod(position.y - uTime * speed, 11.0);
      float x = position.x + sin(uTime * 0.55 + aSeed.z * 6.2831) * 0.42;
      vec3 p = vec3(x, y - 0.3, position.z);
      vec4 mv = modelViewMatrix * vec4(p, 1.0);
      gl_Position = projectionMatrix * mv;
      gl_PointSize = clamp((0.018 + 0.026 * aSeed.x) * uProj / max(0.6, -mv.z), 1.0, 6.0);
      vColor = aColor;
      // 顶部和底部淡出，避免雪凭空出现/消失
      vAlpha = smoothstep(0.0, 1.4, y) * smoothstep(11.0, 9.0, y) * 0.92;
    }
  `,
  fragmentShader: FRAG,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});

/* ---- 发光底盘（雪地上的同心环） ---- */
function buildGround() {
  const N = 5600;
  const pos = new Float32Array(N * 3);
  const col = new Float32Array(N * 3);
  const c = new THREE.Color();
  let i = 0;

  const put = (x, z, h, s, l) => {
    if (i >= N) return;
    const o = i * 3;
    pos[o] = x; pos[o + 1] = 0.012 + Math.random() * 0.012; pos[o + 2] = z;
    c.setHSL(h, s, l);
    col[o] = c.r; col[o + 1] = c.g; col[o + 2] = c.b;
    i++;
  };

  // 树根那片薄薄的亮尘（不做满盘：低机位下整盘会压成一条白带）
  for (let k = 0; k < 900; k++) {
    const a = Math.random() * TAU;
    const r = 2.5 * Math.sqrt(Math.random());
    put(Math.cos(a) * r, Math.sin(a) * r, 0.105, 0.78, 0.30 + Math.random() * 0.22);
  }
  // 三圈
  [1.72, 2.45, 3.15].forEach((R, idx) => {
    const n = 620 - idx * 60;
    for (let k = 0; k < n; k++) {
      const a = Math.random() * TAU;
      const r = R + (Math.random() - 0.5) * 0.05;
      put(Math.cos(a) * r, Math.sin(a) * r, 0.56, 0.14, 0.46 + Math.random() * 0.18);
    }
  });

  // 云形态下地面光环也一起卷进粒子云（否则低机位下它会压成一条白带）
  const cloud = new Float32Array(N * 3);
  for (let k = 0; k < i; k++) {
    const o = k * 3;
    const phi = Math.random() * TAU;
    const ct = Math.random() * 2 - 1;
    const st = Math.sqrt(1 - ct * ct);
    const cr = 2.30 + 1.95 * Math.pow(Math.random(), 0.60);
    cloud[o] = Math.cos(phi) * st * cr;
    cloud[o + 1] = ct * cr * 0.92 + 3.95;
    cloud[o + 2] = Math.sin(phi) * st * cr * 0.85;
  }

  // 沿视线方向压扁：近水平机位下圆环在屏幕上应更扁，符合透视
  for (let k = 0; k < i * 3; k += 3) pos[k + 2] *= 0.55;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aCloudPos', new THREE.BufferAttribute(cloud, 3));
  geo.setDrawRange(0, i);
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 2, 0), 8);
  return geo;
}

const GROUND_MAT = new THREE.ShaderMaterial({
  uniforms: {
    uTime: uniforms.uTime,
    uProj: uniforms.uProj,
    uMorph: uniforms.uMorph,
    uAppear: { value: 0 },
  },
  vertexShader: /* glsl */`
    uniform float uTime, uProj, uAppear, uMorph;
    attribute vec3 aColor;
    attribute vec3 aCloudPos;
    varying vec3 vColor;
    varying float vAlpha;
    void main(){
      vec3 p = mix(position, aCloudPos, uMorph);
      vec4 mv = modelViewMatrix * vec4(p, 1.0);
      gl_Position = projectionMatrix * mv;
      float tw = 1.0;   // 树形态下地面圈固定不动，不要闪烁
      gl_PointSize = clamp(1.7 * uProj / max(0.6, -mv.z), 0.0, 8.0);
      vColor = aColor * (1.0 - 0.35 * uMorph);
      vAlpha = uAppear * tw;
    }
  `,
  fragmentShader: FRAG,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});

const foliage = buildFoliage();
const points = new THREE.Points(foliage.geo, foliageMaterial(1, false, 0.07));
points.frustumCulled = false;
treeGroup.add(points);

const garland = buildGarland();
const garlandPts = new THREE.Points(garland.geo, foliageMaterial(1.55, true, 0.38));
garlandPts.frustumCulled = false;
treeGroup.add(garlandPts);

const snowPts = new THREE.Points(buildSnow(), SNOW_MAT);
snowPts.frustumCulled = false;
scene.add(snowPts);

const groundPts = new THREE.Points(buildGround(), GROUND_MAT);
groundPts.frustumCulled = false;
scene.add(groundPts);   // 放世界坐标：树在自转，地面不能跟着转

/* ------------------------------------------------------------
 * 4. 树干
 * ---------------------------------------------------------- */
const barkTex = new THREE.TextureLoader().load('assets/bark.jpg');
barkTex.wrapS = barkTex.wrapT = THREE.RepeatWrapping;
barkTex.colorSpace = THREE.SRGBColorSpace;
barkTex.repeat.set(2, 1);
const trunkMat = new THREE.MeshBasicMaterial({ map: barkTex, color: 0x9a7a5e, transparent: true, opacity: 0, depthWrite: true });
let trunkBase = 0;   // 生长过程中的基准可见度（0→1），和云形态的淡出分开算
const trunkGroup = new THREE.Group();
treeGroup.add(trunkGroup);

const TRUNK_TOP = 1.34;

// 一根从顶部指向 dir 的圆柱（用来拼枝丫）
function woodBranch(from, dir, len, r0, r1) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r1, r0, len, 8), trunkMat);
  const d = dir.clone().normalize();
  m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d);
  m.position.copy(from).addScaledVector(d, len / 2);
  m.renderOrder = 1;
  trunkGroup.add(m);
  return m;
}

// 主干：只轻微收分，看着像根木头而不是一个锥形桩
const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.125, 0.27, TRUNK_TOP, 18), trunkMat);
trunk.position.y = TRUNK_TOP / 2;
trunk.renderOrder = 1;
trunkGroup.add(trunk);

// 主干上几根残枝（露在裙摆外的那几根最抢眼）
// 残枝尽量压在裙摆附近：再高就被树叶吃掉，只会留下一团黑影
const STUBS = [
  [0.70, 0.35, 0.86, -0.30], [0.86, 2.55, 0.74, -0.34], [1.00, 4.60, 0.60, -0.30],
  [1.14, 1.30, 0.50, -0.28], [1.26, 3.70, 0.42, -0.26],
];
STUBS.forEach(([y, az, len, tilt]) => {
  const dir = new THREE.Vector3(Math.cos(az), tilt, Math.sin(az));
  woodBranch(new THREE.Vector3(Math.cos(az) * 0.06, y, Math.sin(az) * 0.06), dir, len, 0.055, 0.022);
  // 每根残枝再分一根小叉
  const tipDir = new THREE.Vector3(Math.cos(az + 0.5), tilt * 0.6, Math.sin(az + 0.5));
  const tip = new THREE.Vector3(Math.cos(az), y + tilt * len * 0.5, Math.sin(az))
    .addScaledVector(new THREE.Vector3(Math.cos(az), 0, Math.sin(az)), len * 0.55);
  woodBranch(tip, tipDir, len * 0.45, 0.03, 0.012);
});

// 根部外扩
[0.6, 2.3, 4.0].forEach(az => {
  woodBranch(
    new THREE.Vector3(Math.cos(az) * 0.05, 0.16, Math.sin(az) * 0.05),
    new THREE.Vector3(Math.cos(az), -0.62, Math.sin(az)),
    0.46, 0.10, 0.03
  );
});

/* 接地阴影：没有它，树底那圈光环看着像悬浮的盘 */
function shadowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
  g.addColorStop(0, 'rgba(2,4,10,.88)');
  g.addColorStop(0.45, 'rgba(2,4,10,.52)');
  g.addColorStop(1, 'rgba(2,4,10,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
const groundShadow = new THREE.Mesh(
  new THREE.PlaneGeometry(6.2, 6.2),
  new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false, opacity: 0 })
);
groundShadow.rotation.x = -Math.PI / 2;
groundShadow.position.y = 0.02;
groundShadow.scale.set(1, 1, 0.55);
groundShadow.renderOrder = -2;
scene.add(groundShadow);

/* ------------------------------------------------------------
 * 5. 装饰物
 *    6 个「可点」的（照片挂这儿，加金环 + 呼吸，让用户找得到）
 *    + 18 个纯装饰球（参考展示板的密度感）
 * ---------------------------------------------------------- */
// 6 枚可点装饰物：高度均分、方位按黄金角散开、半径有前有后 —— 挂上去的照片才错落
const GOLDEN = 2.39996;
const PHOTO_SPEC = [
  { kind: 'ball', t: 0.86, az: GOLDEN * 0 + 0.45, inset: 0.90, color: 0xf7d38a },
  { kind: 'bell', t: 0.72, az: GOLDEN * 1 + 0.45, inset: 0.98, color: 0xe8c06a },
  { kind: 'ball', t: 0.59, az: GOLDEN * 2 + 0.45, inset: 0.88, color: 0xe2604d },
  { kind: 'star', t: 0.46, az: GOLDEN * 3 + 0.45, inset: 0.96, color: 0xfff2c0 },
  { kind: 'bell', t: 0.32, az: GOLDEN * 4 + 0.45, inset: 0.91, color: 0xd6cfbc },
  { kind: 'ball', t: 0.19, az: GOLDEN * 5 + 0.45, inset: 0.97, color: 0x46c98a },
];

const PLAIN_COLORS = [
  0xd8483e, 0xf0c060, 0xc9d2df, 0x3b6fb5, 0x2f8f5b,
  0xe6a23c, 0xa8443c, 0xdfe6f2,
];

const decorRoots = [];     // 6 个可点装饰物
const decorMeshes = [];    // 射线检测目标
const ornaments = [];      // 全部挂件（用于入场逐个亮起）

// 挂件在粒子云里的落点：散在云球内部，而不是保持树的竖列
function randomCloudPoint() {
  const phi = Math.random() * Math.PI * 2;
  const ct = Math.random() * 2 - 1;
  const st = Math.sqrt(1 - ct * ct);
  const cr = 2.2 + 2.5 * Math.sqrt(Math.random());
  return new THREE.Vector3(Math.cos(phi) * st * cr, ct * cr * 0.86 + 3.95, Math.sin(phi) * st * cr);
}

// 挂件样式：球 / 铃 / 星 / 拐杖糖 / 雪花 / 宝石
const ORNAMENT_KINDS = ['ball', 'ball', 'bell', 'star', 'cane', 'flake', 'gem'];

function makeOrnament(kind, size, color) {
  const g = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({ color });
  const hi = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 });

  if (kind === 'bell') {
    g.add(new THREE.Mesh(new THREE.ConeGeometry(size * 0.95, size * 1.55, 12), mat));
    const b = new THREE.Mesh(new THREE.SphereGeometry(size * 0.28, 8, 6), mat);
    b.position.y = -size * 0.88;
    g.add(b);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(size * 0.2, size * 0.06, 6, 10), mat);
    ring.position.y = size * 0.8;
    g.add(ring);
  } else if (kind === 'star') {
    const geo = new THREE.ExtrudeGeometry(starShape(size * 1.3, size * 0.55), { depth: size * 0.32, bevelEnabled: false });
    geo.translate(0, 0, -size * 0.16);
    g.add(new THREE.Mesh(geo, mat));
  } else if (kind === 'cane') {
    const arc = new THREE.Mesh(new THREE.TorusGeometry(size * 0.66, size * 0.21, 8, 18, Math.PI), mat);
    arc.position.y = size * 0.46;
    arc.rotation.z = Math.PI;
    g.add(arc);
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(size * 0.21, size * 0.21, size * 1.3, 10), mat);
    bar.position.set(-size * 0.66, -size * 0.12, 0);
    g.add(bar);
  } else if (kind === 'flake') {
    for (let i = 0; i < 3; i++) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(size * 2.2, size * 0.2, size * 0.2), mat);
      arm.rotation.z = (i / 3) * Math.PI;
      g.add(arm);
    }
  } else if (kind === 'gem') {
    const o = new THREE.Mesh(new THREE.OctahedronGeometry(size * 1.2), mat);
    o.scale.set(0.82, 1.4, 0.82);
    g.add(o);
  } else {
    const s2 = new THREE.Mesh(new THREE.SphereGeometry(size, 14, 10), mat);
    s2.scale.y = 0.92;
    g.add(s2);
    const h = new THREE.Mesh(new THREE.SphereGeometry(size * 0.3, 6, 5), hi);
    h.position.set(-size * 0.3, size * 0.45, size * 0.6);
    g.add(h);
  }
  return g;
}

function hangPosition(t, az, inset) {
  const y = TREE.baseY + t * (TREE.topY - TREE.baseY);
  const r = radiusAtY(y) * inset;
  return new THREE.Vector3(Math.cos(az) * r, y - 0.10, Math.sin(az) * r);
}

function buildDecorations() {
  const hiMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.72 });

  /* --- 6 个可点装饰物 --- */
  PHOTO_SPEC.forEach((spec, idx) => {
    const g = new THREE.Group();
    const mat = new THREE.MeshBasicMaterial({ color: spec.color });

    if (spec.kind === 'ball') {
      g.add(new THREE.Mesh(new THREE.SphereGeometry(0.165, 18, 14), mat));
      const hi = new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), hiMat);
      hi.position.set(-0.055, 0.08, 0.12);
      g.add(hi);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.034, 0.010, 6, 16), mat);
      ring.position.y = 0.168;
      ring.rotation.x = Math.PI / 2;
      g.add(ring);
    } else if (spec.kind === 'bell') {
      const cone = new THREE.Mesh(new THREE.ConeGeometry(0.125, 0.19, 14), mat);
      g.add(cone);
      const hi = new THREE.Mesh(new THREE.SphereGeometry(0.042, 8, 6), hiMat);
      hi.position.set(-0.04, 0.03, 0.085);
      g.add(hi);
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 8), mat);
      ball.position.y = -0.10;
      g.add(ball);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.028, 0.009, 6, 12), mat);
      ring.position.y = 0.10;
      g.add(ring);
    } else {
      g.add(new THREE.Mesh(new THREE.OctahedronGeometry(0.13), mat));
    }

    // 金环：标记"这里可以点"
    const halo = new THREE.Mesh(
      new THREE.TorusGeometry(0.30, 0.010, 6, 40),
      new THREE.MeshBasicMaterial({ color: 0xffd98f, transparent: true, opacity: 0.42, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    halo.rotation.x = Math.PI / 2;
    g.add(halo);
    g.userData.halo = halo;

    // 发光底晕：和纯装饰球拉开差距的核心视觉——远远就能看出"这个会发光 = 能点"
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: false, opacity: 0.28,
    }));
    glow.scale.set(1.15, 1.15, 1);
    g.add(glow);
    g.userData.glow = glow;

    const p = hangPosition(spec.t, spec.az, spec.inset || 0.92);
    g.position.copy(p);
    g.rotation.y = -spec.az;
    g.scale.setScalar(0.001);
    g.userData.root = g;
    g.userData.photo = true;
    g.traverse(o => { o.userData.root = g; decorMeshes.push(o); });

    g.userData.treePos = g.position.clone();
    g.userData.cloudPos = randomCloudPoint();
    treeGroup.add(g);
    decorRoots.push(g);
    ornaments.push({ obj: g, t: spec.t, photo: true });
  });

  /* --- 18 个纯装饰球 --- */
  for (let i = 0; i < 18; i++) {
    const t = 0.14 + Math.random() * 0.76;
    const az = Math.random() * TAU;
    const size = 0.085 + Math.random() * 0.055;
    const color = PLAIN_COLORS[(Math.random() * PLAIN_COLORS.length) | 0];

    const kind = ORNAMENT_KINDS[(Math.random() * ORNAMENT_KINDS.length) | 0];
    const g = makeOrnament(kind, size, color);

    const p = hangPosition(t, az, 0.94);
    g.position.copy(p);
    g.rotation.y = -az;
    g.scale.setScalar(0.001);
    g.userData.photo = false;

    g.userData.treePos = g.position.clone();
    g.userData.cloudPos = randomCloudPoint();
    treeGroup.add(g);
    ornaments.push({ obj: g, t, photo: false });
  }

  // 从树顶往下依次亮起
  ornaments.sort((a, b) => b.t - a.t);
}
buildDecorations();

/* ------------------------------------------------------------
 * 6. 礼物盒
 * ---------------------------------------------------------- */
const gifts = [];
function buildGifts() {
  const palette = [0xd8483e, 0x2f8f5b, 0xd8b25c, 0x3b6fb5];
  const spots = [
    [-1.85, 0.16, 0.62, 0.44], [1.35, 0.15, 0.78, 0.38],
    [0.32, 0.14, -1.05, 0.34], [-0.95, 0.13, -0.85, 0.30],
  ];
  spots.forEach((s, i) => {
    const [x, y, z, size] = s;
    const g = new THREE.Group();
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(size, size * 0.82, size),
      new THREE.MeshBasicMaterial({ color: palette[i % palette.length], transparent: true })
    );
    g.add(box);
    const ribbonMat = new THREE.MeshBasicMaterial({ color: 0xf3e2b8, transparent: true });
    const r1 = new THREE.Mesh(new THREE.BoxGeometry(size * 1.02, size * 0.86, size * 0.15), ribbonMat);
    const r2 = new THREE.Mesh(new THREE.BoxGeometry(size * 0.15, size * 0.86, size * 1.02), ribbonMat);
    g.add(r1, r2);
    const bow = new THREE.Mesh(new THREE.TorusGeometry(size * 0.16, size * 0.045, 6, 12), ribbonMat);
    bow.position.y = size * 0.45;
    bow.rotation.x = Math.PI / 2;
    g.add(bow);

    g.position.set(x, size * 0.41, z);
    g.rotation.y = Math.random() * Math.PI;
    g.scale.setScalar(0.001);
    scene.add(g);   // 世界坐标固定：礼物摆在雪地上，树自转时礼盒不跟着绕（和地面光环/落雪同理）
    gifts.push(g);
  });
}
buildGifts();

// 每帧要对礼物盒/挂件全体材质赋值（淡出/depthTest），预收集成扁平列表，
// 避免每帧 traverse 全树（24 个 Group × 若干 mesh，60fps 下是纯浪费）
const giftMats = [];
gifts.forEach(g => g.traverse(o => { if (o.material) giftMats.push(o.material); }));
const ornMats = [];
ornaments.forEach(o => o.obj.traverse(n => { if (n.material) ornMats.push(n.material); }));

/* ------------------------------------------------------------
 * 7. 树顶星（飞入 + 自发光晕）
 * ---------------------------------------------------------- */
const starWrap = new THREE.Group();
scene.add(starWrap);

function starShape(outer, inner, pts = 5) {
  const s = new THREE.Shape();
  for (let i = 0; i < pts * 2; i++) {
    const rad = i % 2 ? inner : outer;
    const a = (i / (pts * 2)) * Math.PI * 2 + Math.PI / 2;   // 起点在正上方 → 五角星是正的
    const x = Math.cos(a) * rad, y = Math.sin(a) * rad;
    i === 0 ? s.moveTo(x, y) : s.lineTo(x, y);
  }
  s.closePath();
  return s;
}

const starMesh = new THREE.Mesh(
  (() => {
    const g = new THREE.ExtrudeGeometry(starShape(0.46, 0.19), {
      depth: 0.09, bevelEnabled: false,   // 五角星的凹角处倒角会自交，产生黑色碎三角
    });
    g.translate(0, 0, -0.05);
    return g;
  })(),
  new THREE.MeshBasicMaterial({ color: 0xffe9a8, side: THREE.FrontSide, transparent: true })
);
starWrap.add(starMesh);

function glowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const grd = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, 'rgba(255,236,180,1)');
  grd.addColorStop(0.25, 'rgba(255,214,120,.55)');
  grd.addColorStop(0.6, 'rgba(255,190,90,.14)');
  grd.addColorStop(1, 'rgba(255,180,80,0)');
  ctx.fillStyle = grd;
  ctx.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const starGlow = new THREE.Sprite(new THREE.SpriteMaterial({
  map: glowTexture(), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, opacity: 0.85,
}));
starGlow.scale.set(2.0, 2.0, 1);
starWrap.add(starGlow);
starWrap.scale.setScalar(0.001);

const STAR_LOCAL_Y = TREE.topY + 0.44;

/* ------------------------------------------------------------
 * 8. 会话状态
 * ---------------------------------------------------------- */
const S = {
  phase: 'intro',      // intro | ready
  t: 0,                // 入场计时
  morph: 0,            // 0 树 / 1 云
  morphTarget: 0,
  az: 0,               // 相机方位角：恒为 0（相机钉死在世界坐标，拖拽改转 S.spin），仅保留给星星朝向补偿
  spin: 0,             // 粒子云自转
  accel: 0,
  accelTarget: 0,
  growth: 0,
};

/* ------------------------------------------------------------
 * 9. 相机
 * ---------------------------------------------------------- */
let camDist = 15.8;

function placeCamera() {
  const d = camDist;
  camera.position.set(Math.sin(S.az) * d, CAM.height, Math.cos(S.az) * d);
  camera.lookAt(0, CAM.height, 0);
}

const raycaster = new THREE.Raycaster();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();

function worldAtNDC(nx, ny, planeZ = 0) {
  raycaster.setFromCamera(new THREE.Vector2(nx, ny), camera);
  const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -planeZ);
  const out = new THREE.Vector3();
  raycaster.ray.intersectPlane(plane, out);
  return out;
}

/* ------------------------------------------------------------
 * 10. 入场动画（13 秒，全部实时渲染）
 * ---------------------------------------------------------- */
let starCurve = null;
let starLanded = false;

function resetStarCurve() {
  const top = new THREE.Vector3(0, STAR_LOCAL_Y, 0);
  const start = worldAtNDC(1.18, -1.12, 0);
  const mid = start.clone().lerp(top, 0.55).add(new THREE.Vector3(0.9, 1.9, 0));
  starCurve = new THREE.QuadraticBezierCurve3(start, mid, top);
}

// 从起飞到收尾是一条连续的缓出曲线，6.0s 时正好 4π（2 圈，回到正面，切换无跳变）
function introSpin(t) {
  const u = clamp((t - 0.8) / 5.2, 0, 1);
  return Math.PI * 4 * (1 - Math.pow(1 - u, 3));
}

function updateIntro(t) {
  // —— 背景亮起 0~0.8s
  bgEl.style.opacity = smoothstep(0, 1.0, t).toFixed(3);

  // —— 镜头轻微推进，4.8s 回到 14（贯穿整个生长过程）
  if (t < 6.5) {
    const e = easeInOutCubic(clamp(t / 4.8, 0, 1));
    camDist = lerp(15.2, CAM.distTree, e);
  } else {
    camDist = CAM.distTree;
  }

  // —— 星 0.8~1.8s 飞向树顶
  if (!starCurve) resetStarCurve();
  if (t < 0.75) {
    starWrap.scale.setScalar(0.001);
  } else if (t < 1.8) {
    const e = easeInOutCubic(clamp((t - 0.8) / 1.0, 0, 1));
    starWrap.position.copy(starCurve.getPoint(e));
    starWrap.scale.setScalar(lerp(0.3, 1, smoothstep(0, 0.35, e)));
    starWrap.rotation.set(0, S.az + introSpin(t), 0);   // 飞行时已经在慢慢转
    starGlow.material.opacity = 0.55 + 0.45 * e;
  } else {
    // —— 1.8s 起持续自转，边转边撒；转速缓降，到 6s 正好停回正面（整 3 圈，收尾无跳变）
    if (!starLanded) {
      starLanded = true;
      treeGroup.add(starWrap);
      starWrap.position.set(0, STAR_LOCAL_Y, 0);
    }
    const u = clamp((t - 1.8) / 4.2, 0, 1);
    starWrap.rotation.set(0, S.az + introSpin(t), 0);
    starWrap.scale.setScalar(1 + 0.07 * Math.sin(t * 2.2));
    starGlow.material.opacity = 0.75 + 0.25 * (1 - u);
  }

  // —— 生长 1.8~5.8s：和自转重叠，粒子从星里落下时星还在转（4s 撒完，比旧版快 2.5s）
  if (t < 1.8) S.growth = 0;
  else if (t < 5.8) S.growth = 1 - Math.pow(1 - clamp((t - 1.8) / 4.0, 0, 1), 1.7);
  else S.growth = 1;

  uniforms.uGrowth.value = S.growth;
  trunkBase = smoothstep(0.86, 0.995, S.growth);
  trunkMat.opacity = trunkBase;

  // —— 装饰物随生长逐个亮起（生长 1.8s 起，4s 撒完）
  // 挂件用和粒子一模一样的 delay 公式（d0 = 1 - 高度比例），
  // 这样它就是"跟着那一圈粒子一起浮出来"，而不是等树长完再统一冒出来。
  ornaments.forEach(o => {
    const d0 = 1 - o.t;
    // +0.14 的偏移：粒子的 appear 窗口是 [d0*0.74, +0.28]，等它们落到位置再弹挂件，
    // 否则会出现"粒子还在半空、挂件已经挂在空处"
    const sp = smoothstep(d0 * 0.74 + 0.14, Math.min(1.0, d0 * 0.74 + 0.40), S.growth);
    o.obj.scale.setScalar(sp <= 0 ? 0.001 : Math.max(0.001, easeOutBack(sp)));
    o.obj.visible = sp > 0;
  });

  // —— 发光底盘随树一起亮
  GROUND_MAT.uniforms.uAppear.value = smoothstep(0.72, 0.98, S.growth) * 0.15;
  groundShadow.material.opacity = smoothstep(0.55, 0.95, S.growth) * 0.9;

  // —— 礼物 5.9~6.8s（起点放宽、间隔回到 0.12）
  gifts.forEach((g, i) => {
    const st = 5.9 + i * 0.12;
    const sp = clamp((t - st) / 0.5, 0, 1);
    g.scale.setScalar(sp <= 0 ? 0.001 : Math.max(0.001, easeOutBack(sp)));
    g.visible = sp > 0;
  });

  S.az = 0;   // 取消整树环绕：相机不动，树自转已经够看，也不会带得地面椭圆乱晃
}

/* ------------------------------------------------------------
 * 11. 交互
 * ---------------------------------------------------------- */
const pointers = new Map();
let dragMoved = 0;
let downTime = 0;
let pinchStart = 0;
let pinchArmed = false;
let longPressTimer = 0;
let lastTapOnPhoto = false;

function setMorph(v) { S.morphTarget = clamp(v, 0, 1); }

function onDown(e) {
  if (e.target.closest('.photo')) { lastTapOnPhoto = true; return; }
  lastTapOnPhoto = false;
  if (S.phase === 'intro') return;

  // 侧显时存逻辑坐标：拖动方向按用户看到的"横向"计算
  const p0 = mapPoint(e.clientX, e.clientY);
  pointers.set(e.pointerId, p0);
  downTime = performance.now();
  dragMoved = 0;

  if (pointers.size === 1) {
    canvas.classList.add('dragging');
    clearTimeout(longPressTimer);
    longPressTimer = setTimeout(() => {
      if (dragMoved < 8 && S.morph > 0.45) S.accelTarget = 1;
    }, 240);
  } else if (pointers.size === 2) {
    clearTimeout(longPressTimer);
    S.accelTarget = 0;
    const [a, b] = [...pointers.values()];
    pinchStart = Math.hypot(a.x - b.x, a.y - b.y);
    pinchArmed = pinchStart > 20;
  }
}

function onMove(e) {
  if (!pointers.has(e.pointerId) || S.phase === 'intro') return;
  const prev = pointers.get(e.pointerId);
  const p = mapPoint(e.clientX, e.clientY);
  const dx = p.x - prev.x;
  pointers.set(e.pointerId, p);

  if (pointers.size === 1) {
    dragMoved += Math.abs(dx);
    if (dragMoved > 6) {
      clearTimeout(longPressTimer);
      S.accelTarget = 0;
      // 拖拽转树、不转相机：相机一旦绕转，世界坐标里的光环/落雪/地影在画面上会跟着歪。
      // 直接把增量加到树自转角上（方向和旧版相机环绕的视觉效果一致：往右拖、树正面往右走）。
      S.spin += dx * 0.006;
    }
  } else if (pointers.size === 2 && pinchArmed) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const ratio = d / (pinchStart || d);
    if (ratio > 1.4) setMorph(1);
    else if (ratio < 0.7) setMorph(0);
  }
}

function onUp(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  clearTimeout(longPressTimer);
  S.accelTarget = 0;
  if (pointers.size === 0) canvas.classList.remove('dragging');
  if (pointers.size < 2) pinchArmed = false;

  const dt = performance.now() - downTime;
  if (pointers.size === 0 && dragMoved < 8 && dt < 320 && !lastTapOnPhoto) {
    handleTap(e.clientX, e.clientY);
  }
}

function handleTap(cx, cy) {
  if (S.phase !== 'ready') return;
  if (openEntry) { closePhoto(openEntry); return; }   // 有图开着，先收起
  if (S.morph < 0.55) return;          // §4.1 树形态不响应任何点击

  const p = mapPoint(cx, cy);
  let nx, ny;
  if (flOn) {
    // 侧显：getBoundingClientRect 是旋转后的包围盒，不能用；clientWidth 是逻辑布局尺寸，不受 transform 影响
    nx = (p.x / frameEl.clientWidth) * 2 - 1;
    ny = -(p.y / frameEl.clientHeight) * 2 + 1;
  } else {
    const rect = frameEl.getBoundingClientRect();
    nx = ((p.x - rect.left) / rect.width) * 2 - 1;
    ny = -((p.y - rect.top) / rect.height) * 2 + 1;
  }
  raycaster.setFromCamera(new THREE.Vector2(nx, ny), camera);
  const hits = raycaster.intersectObjects(decorMeshes, false);
  if (hits.length) {
    const root = hits[0].object.userData.root;
    openPhoto(root);
  }
}

frameEl.addEventListener('pointerdown', onDown);
window.addEventListener('pointermove', onMove);
window.addEventListener('pointerup', onUp);
window.addEventListener('pointercancel', onUp);
frameEl.addEventListener('contextmenu', e => e.preventDefault());

// 滚轮：不同设备 deltaY 差几十倍（鼠标一格 100，触控板一次 1~5），
// 直接拿 deltaY 累加会让触控板永远滚不回去，所以归一化后再按阈值切换。
let wheelAcc = 0;
frameEl.addEventListener('wheel', e => {
  if (S.phase === 'intro') return;
  e.preventDefault();
  const norm = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaMode === 2 ? e.deltaY * 600 : e.deltaY;
  wheelAcc = clamp(wheelAcc + norm, -600, 600);
  if (wheelAcc > 150) { setMorph(1); wheelAcc = 0; }        // 往下滚 → 散成粒子云
  else if (wheelAcc < -150) { setMorph(0); wheelAcc = 0; }  // 往上滚 → 收回成树
}, { passive: false });

/* 跳过按钮 */
$('btnSkip').addEventListener('click', () => {
  if (S.phase !== 'intro') return;
  finishIntro();
});

/* —— 背景音乐（v81）：音乐盒版 Jingle Bells（公有领域旋律，程序合成）。
 * 浏览器禁止自动播放带声音频：首次触摸页面任意处即起播（轻音量循环）；
 * 右上角按钮手动开关。点按钮的首次交互不触发全局起播，由按钮自己接管。 */
const bgm = $('bgm'), musicBtn = $('musicBtn');
function bgmSync() { musicBtn.classList.toggle('is-playing', !bgm.paused && !bgm.ended); }
function bgmStart() {
  bgm.volume = 0.3;   // 真录音母带电平高，比合成版调低一档
  bgm.play().then(bgmSync).catch(bgmSync);   // 极端环境下被拒也不打断主功能
}
document.addEventListener('pointerdown', function onFirstTouch(e) {
  if (e.target && e.target.closest && e.target.closest('#musicBtn')) return;
  document.removeEventListener('pointerdown', onFirstTouch);
  bgmStart();
});
musicBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (bgm.paused) bgmStart(); else { bgm.pause(); bgmSync(); }
});
bgm.addEventListener('play', bgmSync);
bgm.addEventListener('pause', bgmSync);
bgm.addEventListener('ended', bgmSync);   // loop=true 理论不触发，兜底

/* ------------------------------------------------------------
 * 12. 图库 / 照片（子树 C 方案：一棵子树 = 一条 URL = 图库组合 + 树名）
 *   图库 token：s1~s10 = 内置素材，u<id> = 云端审核通过的照片
 *   子树 URL：?sharecode=...&p=s3,u12,s1&n=小明的树（p=所选照片、n=树名）
 *   子树页只挂所选的这几张（不足 6 张时空位留作装饰物），不再提供分享/上传
 * ---------------------------------------------------------- */
const PHOTO_COUNT = 10;
const photoLayer = $('photos');
let photos = [];           // { decor, el, img, state:'hung'|'open'|'moving', timer, opened, token }
let openEntry = null;
let bigSize = 600;

const LOCAL_TOKENS = Array.from({ length: PHOTO_COUNT }, (_, i) => 's' + (i + 1));
const localSrcOf = tok => `assets/photos/photo${tok.slice(1)}.jpg`;

/* 图库池：token → 预加载 Image（海报拼贴与选图行共用同一份） */
const poolImgs = new Map();
const poolOrder = [];      // 选图行展示顺序 = 内置素材 + 云端已通过
LOCAL_TOKENS.forEach(tok => {
  const im = new Image();
  im.src = localSrcOf(tok);
  poolImgs.set(tok, im);
  poolOrder.push(tok);
});
function srcOfToken(tok) {
  const im = poolImgs.get(tok);
  return im ? im.src : '';
}

/* 子树落地参数解析（不存在/非法则视为主树） */
const SUBTREE = (() => {
  const sp = new URLSearchParams(location.search);
  const raw = sp.get('p');
  if (!raw) return null;
  const seen = new Set();
  const tokens = [];
  raw.split(',').map(s => s.trim()).forEach(t => {
    if (seen.has(t)) return;
    if (!/^s([1-9]|10)$/.test(t) && !/^u[1-9]\d*$/.test(t)) return;
    seen.add(t);
    tokens.push(t);
  });
  if (!tokens.length) return null;
  const name = (sp.get('n') || '').trim().slice(0, 20);
  return { tokens: tokens.slice(0, 6), name };
})();

/* 云端已通过照片全站共用一次拉取：树上合并 / 选图池 / 子树 u 占位补齐 吃同一份缓存 */
let _approvedP = null;
function getApproved() {
  if (!_approvedP) {
    _approvedP = window.XTreePhotoStore
      ? window.XTreePhotoStore.ready().then(() => window.XTreePhotoStore.approved())
      : Promise.resolve([]);
    _approvedP.catch(() => { _approvedP = null; });   // 失败允许下次重取
  }
  return _approvedP;
}

/* 云端 approved 照片并入图库池（token = u<id>，幂等） */
function addApprovedToGallery(items) {
  let added = false;
  (items || []).forEach(p => {
    if (!p || !p.dataUrl) return;
    const tok = 'u' + p.id;
    if (poolImgs.has(tok)) return;
    const im = new Image();
    im.onload = () => { if (posterConfirmed && posterSel.has(tok)) refreshPoster(); };   // 解码完补画海报
    im.src = p.dataUrl;
    poolImgs.set(tok, im);
    poolOrder.push(tok);
    added = true;
  });
  if (added && $('pickRow').children.length) buildPickRow();   // 选图行已建过才需要重建
  return added;
}

function buildPhotoSet() {
  // 子树：只挂 URL 里选定的那几张（不足 6 张其余留作装饰物）；
  // 主树：从整个图库（内置 + 云端已通过）随机取 6 张（先内置随机，云端回来重洗合并池）
  const tokens = SUBTREE
    ? SUBTREE.tokens.slice(0, decorRoots.length)
    : shuffle(LOCAL_TOKENS).slice(0, decorRoots.length);

  decorRoots.forEach((decor, i) => {
    if (i >= tokens.length) return;                 // 子树不足 6 张：空位不挂照片
    const token = tokens[i];
    const el = document.createElement('div');
    el.className = 'photo is-hung';
    const img = document.createElement('img');
    img.src = token[0] === 'u' ? localSrcOf(LOCAL_TOKENS[i % LOCAL_TOKENS.length]) : localSrcOf(token);
    img.alt = '许愿照片';
    el.appendChild(img);
    photoLayer.appendChild(el);

    const entry = { decor, el, img, state: 'hung', timer: 0, opened: false, token };
    el.addEventListener('click', ev => {
      ev.stopPropagation();
      if (entry.state === 'open') closePhoto(entry);
      else if (entry.state === 'hung' && entry.opened) expandPhoto(entry);   // 缩回后还能再点开
    });
    photos.push(entry);
  });

  // 云端照片异步到位：主树重洗合并池；子树把 u<id> 的占位换成真图（被撤下/删除的保持占位素材，不报错）
  getApproved()
    .then(items => {
      addApprovedToGallery(items);
      if (SUBTREE) {
        const byId = new Map(items.map(p => [p.id, p]));
        photos.forEach(e => {
          if (e.token && e.token[0] === 'u') {
            const it = byId.get(Number(e.token.slice(1)));
            if (it && it.dataUrl) e.img.src = it.dataUrl;
          }
        });
      } else if (items.length) {
        const merged = shuffle([...LOCAL_TOKENS, ...items.map(p => 'u' + p.id)]).slice(0, photos.length);
        photos.forEach((e, i) => {
          e.token = merged[i];
          e.img.src = srcOfToken(merged[i]);
        });
      }
    })
    .catch(err => console.warn('[photos] 云端照片获取失败，保持默认素材：', err && err.message));
}

/* 子树界面：隐藏上传/分享，亮出「回主树」，品牌位显示树名 */
function applySubtreeUI() {
  if (!SUBTREE) return;
  $('btnUpload').classList.add('is-hidden');
  $('btnPoster').classList.add('is-hidden');
  $('btnBackMain').classList.remove('is-hidden');
  if (SUBTREE.name) {
    $('brandName').textContent = SUBTREE.name;
    document.title = SUBTREE.name + ' · 圣诞树';
  }
  $('btnBackMain').addEventListener('click', () => { location.href = CONFIG.shareUrl || location.pathname; });
}

function sizePhotos() {
  const w = frameEl.clientWidth, h = frameEl.clientHeight;
  bigSize = Math.min(w, h) * 0.6;       // §4.2 最大占屏 60%
  photos.forEach(p => {
    p.el.style.width = bigSize + 'px';
    p.el.style.height = bigSize + 'px';
    p.el.style.marginLeft = (-bigSize / 2) + 'px';
    p.el.style.marginTop = (-bigSize / 2) + 'px';
  });
  // 打开态照片不参与每帧定位（updateHungPhotos 只管 hung），窗口变化后必须手动重新居中，
  // 否则停在旧中心 —— 放大窗口时就会"卡"在新画幅的左上角
  if (openEntry && openEntry.state === 'open' && w && h) {
    openEntry.el.style.transform = `translate3d(${w / 2}px, ${h / 2}px, 0) scale(1)`;
  }
}

function decorScreen(decor) {
  decor.getWorldPosition(_v);
  _p.copy(_v).project(camera);
  const w = frameEl.clientWidth, h = frameEl.clientHeight;
  const x = (_p.x * 0.5 + 0.5) * w;
  const y = (-_p.y * 0.5 + 0.5) * h;
  const dist = Math.max(0.5, camera.position.distanceTo(_v));
  const pxPerWorld = uniforms.uProj.value / dist;
  const small = 2.0 * 0.30 * pxPerWorld;   // 装饰物尺寸的 2 倍，方便再次点击
  return { x, y, scale: clamp(small / bigSize, 0.02, 1) };
}

let photosHidden = true;   // intro 期间照片层已隐藏，别每帧重复写 DOM
function updateHungPhotos() {
  if (S.phase !== 'ready') {
    if (!photosHidden) {
      photosHidden = true;
      photos.forEach(p => { p.el.style.opacity = 0; });
    }
    return;
  }
  photosHidden = false;
  for (const p of photos) {
    if (p.state !== 'hung') continue;
    const s = decorScreen(p.decor);
    if (!p.opened) { p.el.style.opacity = 0; p.el.style.pointerEvents = 'none'; continue; }
    p.el.style.opacity = 1;          // 收回树形态时也留着，只是跟着镜头变小
    p.el.style.pointerEvents = 'auto';
    p.el.style.transform = `translate3d(${s.x}px, ${s.y}px, 0) scale(${s.scale})`;
  }
}

function expandPhoto(entry) {
  if (!entry || entry.state === 'moving' || entry.state === 'open') return;
  if (openEntry && openEntry !== entry) closePhoto(openEntry);

  const s = decorScreen(entry.decor);
  const w = frameEl.clientWidth, h = frameEl.clientHeight;
  if (!w || !h) return;                  // 画幅还没量出尺寸时别开，否则 to 会落在 (0,0)

  const from = `translate3d(${s.x}px, ${s.y}px, 0) scale(${s.scale})`;
  const to = `translate3d(${w / 2}px, ${h / 2}px, 0) scale(1)`;

  entry.el.style.transform = from;
  entry.el.style.opacity = 1;
  entry.el.style.zIndex = String(++photoZ);   // DOM 顺序决定堆叠，后开的必须顶到最上
  entry.state = 'moving';

  const anim = entry.el.animate(
    [{ transform: from }, { transform: to }],
    { duration: 250, easing: 'cubic-bezier(.22,.9,.24,1)' }
  );
  anim.onfinish = () => {
    if (!entry.el) return;
    entry.state = 'open';
    entry.el.style.transform = to;
    entry.el.classList.remove('is-hung');
    entry.el.classList.add('is-open');
    entry.el.style.pointerEvents = 'auto';     // 内联样式会压过 CSS，必须显式恢复
    entry.decor.visible = false;               // 装饰物只是容器，照片取走后就没它的事了
    openEntry = entry;
    armAutoClose(entry);
  };
}

function openPhoto(decor) {
  expandPhoto(photos.find(p => p.decor === decor));
}

function armAutoClose(entry) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (entry.state === 'open') closePhoto(entry);
  }, 3000);                                   // §4.2 3 秒无操作缩回
}

function closePhoto(entry) {
  if (!entry || (entry.state !== 'open' && entry.state !== 'moving')) return;
  entry.opened = true;
  clearTimeout(entry.timer);
  if (openEntry === entry) openEntry = null;

  const s = decorScreen(entry.decor);
  const w = frameEl.clientWidth, h = frameEl.clientHeight;
  const from = entry.el.style.transform || `translate3d(${w / 2}px, ${h / 2}px, 0) scale(1)`;
  const to = `translate3d(${s.x}px, ${s.y}px, 0) scale(${s.scale})`;

  entry.state = 'moving';
  entry.el.classList.remove('is-open');
  entry.el.classList.add('is-hung');

  const anim = entry.el.animate(
    [{ transform: from }, { transform: to }],
    { duration: 250, easing: 'cubic-bezier(.4,0,.2,1)' }
  );
  anim.onfinish = () => {
    entry.state = 'hung';
    entry.el.style.transform = to;
    entry.el.style.opacity = 1;
    entry.el.style.pointerEvents = 'auto';
  };
}

/* ------------------------------------------------------------
 * 13. 分享海报 1080×1920（子树海报：二维码指向 ?p=…&n=… 的子树）
 * ---------------------------------------------------------- */
function drawQR(ctx, text, x, y, size) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const cell = size / n;
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x, y, size, size);
  ctx.fillStyle = '#0b1224';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) ctx.fillRect(x + c * cell, y + r * cell, cell + 0.6, cell + 0.6);
    }
  }
  ctx.restore();
}

/* ---- 分享选图 ----
 * 选图池 = 图库（内置 s1~s10 + 云端 approved u<id>），最多选 6 张；
 * 填树名 → 确认后生成海报，二维码 = 主链接 + &p=所选token&n=树名 → 指向这棵子树。 */
let posterSel = new Set();
let posterConfirmed = false;   // 未点「确定图片，生成海报」之前不渲染海报

function syncPickRow() {
  [...$('pickRow').children].forEach(d => d.classList.toggle('on', posterSel.has(d.dataset.src)));
}

function buildPickRow() {
  const row = $('pickRow');
  row.innerHTML = '';
  poolOrder.forEach(key => {
    const d = document.createElement('div');
    d.className = 'thumb';
    d.dataset.src = key;
    const im = document.createElement('img');
    im.src = srcOfToken(key);
    im.alt = '';
    d.appendChild(im);
    const tk = document.createElement('span');
    tk.className = 'tick';
    tk.textContent = '✓';
    d.appendChild(tk);
    d.addEventListener('click', () => {
      if (posterSel.has(key)) posterSel.delete(key);
      else if (posterSel.size >= 6) { toast('最多选 6 张'); return; }
      else posterSel.add(key);
      d.classList.toggle('on', posterSel.has(key));
      if (posterConfirmed) refreshPoster();
    });
    row.appendChild(d);
  });
  syncPickRow();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* 照片拼贴：横版海报里放在左下角，斜一点、高低错开 */
function drawCollage(ctx, W, H, srcs) {
  const items = srcs.map(x => poolImgs.get(x)).filter(im => im && im.complete && im.naturalWidth);
  const n = items.length;
  if (!n) return;

  const size = n <= 2 ? 190 : n <= 4 ? 165 : 145;
  const step = n > 1 ? Math.min(size * 1.02, (W * 0.5 - 70) / (n - 1)) : 0;
  const startX = 70;
  const baseY = H - 152;

  items.forEach((im, i) => {
    const cx = startX + step * i + size / 2;
    const cy = baseY + (i % 2 ? 11 : -11);
    const rot = (i - (n - 1) / 2) * 0.05;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);

    ctx.shadowColor = 'rgba(0,0,0,.55)';
    ctx.shadowBlur = 20;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = '#ffffff';
    roundRect(ctx, -size / 2, -size / 2, size, size, 8);
    ctx.fill();
    ctx.shadowColor = 'transparent';

    const pad = 6;
    ctx.save();
    roundRect(ctx, -size / 2 + pad, -size / 2 + pad, size - pad * 2, size - pad * 2, 4);
    ctx.clip();
    ctx.drawImage(im, -size / 2 + pad, -size / 2 + pad, size - pad * 2, size - pad * 2);
    ctx.restore();
    ctx.restore();
  });
}

let posterCanvas = null;
let photoZ = 1;

/* 画一版子树海报：qrText = 指向子树（?p=…&n=…）的链接，qrCap 是卡片上两行文案，bottomName = 树名 */
const QR_CAPTIONS = {
  subtree: ['扫码来看我的树', '来给这棵树挂份祝福吧'],
};
function renderPosterCanvas(title, qrText, qrCap, bottomName) {
  const W = 1920, H = 1080;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');

  // 用「树形态」取景：同一帧内改 uniform → 渲染 → 取图 → 还原，浏览器还没绘制，看不到闪动
  const keepMorph = uniforms.uMorph.value;
  const keepDist = camDist;
  const keepSpin = treeGroup.rotation.y;

  uniforms.uMorph.value = 0;
  camDist = CAM.distTree;
  placeCamera();

  const keepStarVis = starMesh.visible;
  const keepStarOp = starMesh.material.opacity;
  const keepGlowOp = starGlow.material.opacity;
  const keepTrunkVis = trunkGroup.visible;
  const keepTrunkOp = trunkMat.opacity;
  starMesh.visible = true;
  starMesh.material.opacity = 1;
  starGlow.material.opacity = 0.85;
  starWrap.rotation.set(0, -treeGroup.rotation.y, 0);   // 星是 treeGroup 子节点，要减掉树自转才正对镜头
  starWrap.scale.setScalar(1);
  trunkGroup.visible = true;
  trunkMat.opacity = 1;
  groundShadow.material.opacity = 0.9;
  gifts.forEach(g => { g.visible = true; });

  // 云形态下挂件被挪到了云球坐标、还放大了，截图时要摆回树上，否则会飘在天空里
  const keepOrnPos = ornaments.map(o => o.obj.position.clone());
  ornaments.forEach(o => {
    o.obj.position.copy(o.obj.userData.treePos);
    o.obj.scale.setScalar(1);
  });

  renderer.render(scene, camera);

  const src = renderer.domElement;

  // 背景层（16:9，和画布完全一致，不裁切）
  if (bgReady) ctx.drawImage(bgImage, 0, 0, W, H);

  // 补画 DOM 层那圈暗场
  const halo = ctx.createRadialGradient(W * 0.60, H * 0.52, 0, W * 0.60, H * 0.52, H * 0.70);
  halo.addColorStop(0, 'rgba(3,7,18,.80)');
  halo.addColorStop(0.42, 'rgba(3,7,18,.58)');
  halo.addColorStop(0.66, 'rgba(3,7,18,.22)');
  halo.addColorStop(0.84, 'rgba(3,7,18,0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, W, H);

  ctx.drawImage(src, 0, 0, W, H);

  ornaments.forEach((o, i) => { o.obj.position.copy(keepOrnPos[i]); });

  starMesh.visible = keepStarVis;
  starMesh.material.opacity = keepStarOp;
  starGlow.material.opacity = keepGlowOp;
  trunkGroup.visible = keepTrunkVis;
  trunkMat.opacity = keepTrunkOp;

  uniforms.uMorph.value = keepMorph;
  camDist = keepDist;
  placeCamera();
  renderer.render(scene, camera);

  // 顶部渐变 + 标题
  const grad = ctx.createLinearGradient(0, 0, 0, H * 0.30);
  grad.addColorStop(0, 'rgba(3,7,18,.86)');
  grad.addColorStop(0.55, 'rgba(3,7,18,.34)');
  grad.addColorStop(1, 'rgba(3,7,18,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H * 0.30);

  const lines = (title || CONFIG.posterTitle).split('/').map(t => t.trim()).filter(Boolean);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.font = '600 58px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';
  ctx.shadowColor = 'rgba(0,0,0,.55)';
  ctx.shadowBlur = 22;
  lines.slice(0, 2).forEach((line, i) => {
    ctx.fillText(line, W / 2, 92 + i * 76);
  });
  ctx.shadowBlur = 0;

  drawCollage(ctx, W, H, [...posterSel]);

  // 右下角白色卡片（横版：二维码在左，文字在右）
  const cardW = 476, cardH = 190;
  const cardX = W - cardW - 56, cardY = H - cardH - 56;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.5)';
  ctx.shadowBlur = 50;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = 'rgba(255,255,255,.97)';
  roundRect(ctx, cardX, cardY, cardW, cardH, 26);
  ctx.fill();
  ctx.restore();

  const qrSize = 132;
  drawQR(ctx, qrText, cardX + 26, cardY + (cardH - qrSize) / 2, qrSize);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#0d1424';
  ctx.font = '700 31px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';
  ctx.fillText(qrCap[0], cardX + 176, cardY + 76);
  ctx.fillStyle = '#6b7488';
  ctx.font = '400 21px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';
  ctx.fillText(qrCap[1], cardX + 176, cardY + 112);
  ctx.fillStyle = '#9aa3b5';
  ctx.font = '400 17px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';
  ctx.fillText(bottomName || CONFIG.treeName, cardX + 176, cardY + 144);

  return cv;
}

let posterBuilding = false;
let titleTimer = 0;

/* 当前选择 → 子树链接：主链接 + &p=token 列表 + &n=树名 */
function buildSubtreeShareUrl() {
  const base = CONFIG.shareUrl || location.href;
  const toks = [...posterSel];
  const name = ($('treeNameInput').value || '').trim();
  const sep = base.includes('?') ? '&' : '?';
  let url = base + sep + 'p=' + encodeURIComponent(toks.join(','));
  if (name) url += '&n=' + encodeURIComponent(name);
  return { url, toks, name };
}

async function renderPosterFlow() {
  if (posterBuilding) return;
  posterBuilding = true;
  const box = $('posterBox');
  const title = $('posterTitle').value || CONFIG.posterTitle;
  const { url, name } = buildSubtreeShareUrl();
  try {
    let cv;
    try {
      cv = renderPosterCanvas(title, url, QR_CAPTIONS.subtree, name);
    } catch (err) {
      console.error('[poster] canvas failed', err);
      toast('海报生成失败：' + err.message, 4000);
      return;
    }
    box.innerHTML = '';
    // 微信内置浏览器长按 canvas 无保存菜单 → 转 dataURL 塞进真 <img>，长按即可保存
    const dataUrl = cv.toDataURL('image/jpeg', 0.92);
    const img = document.createElement('img');
    img.className = 'poster-img';
    img.src = dataUrl;
    img.alt = '圣诞树海报';
    img.addEventListener('click', () => openPosterZoom(dataUrl));
    box.appendChild(img);
    box.hidden = false;
    posterCanvas = cv;
    $('btnSavePoster').disabled = false;
    $('posterState').textContent = '已生成 ✓ 扫海报右下角二维码，看到的就是你选的这几张照片组成的树';
  } finally {
    posterBuilding = false;
  }
}

function refreshPoster() {
  if (!posterConfirmed) return;   // 未确认（未点生成）前不渲染，改动只更新勾选态
  renderPosterFlow().catch(e => console.error('[poster]', e));
}

function showPoster() {
  // 默认勾选当前树上挂的照片（token 直接对应图库）
  if (!posterSel.size) {
    photos.forEach(p => { if (p.token) posterSel.add(p.token); });
  }
  if (!$('pickRow').children.length) buildPickRow();
  // 云端已通过照片追加进选图池（幂等）
  getApproved()
    .then(items => { addApprovedToGallery(items); })
    .catch(() => { /* 取不到就只显示内置素材，不打断海报 */ });
  $('posterSheet').classList.add('is-on');
}

function resetPosterSheet() {
  posterConfirmed = false;
  posterCanvas = null;
  $('posterBox').hidden = true;
  $('posterBox').innerHTML = '';
  $('btnSavePoster').disabled = true;
  $('posterState').textContent = '';
  $('treeNameInput').value = '';
  $('posterTitle').value = CONFIG.posterTitle;
}

$('btnPoster').addEventListener('click', () => {
  resetPosterSheet();
  showPoster();
});

$('btnMakePoster').addEventListener('click', () => {
  // 仅在用户确定名字与图片后才生成海报
  const name = ($('treeNameInput').value || '').trim();
  if (!name) { toast('先给这棵树起个名字', 2600); $('treeNameInput').focus(); return; }
  if (!posterSel.size) { toast('至少选 1 张照片', 2600); return; }
  posterConfirmed = true;
  renderPosterFlow().catch(e => { console.error('[poster]', e); toast('海报生成失败：' + (e && e.message || ''), 3600); });
});

$('posterTitle').addEventListener('input', () => {
  clearTimeout(titleTimer);
  titleTimer = setTimeout(refreshPoster, 420);
});
$('treeNameInput').addEventListener('input', () => {
  clearTimeout(titleTimer);
  titleTimer = setTimeout(refreshPoster, 420);
});

/* ---- 海报放大层：微信内 a[download] 失效，长按 <img dataURL> 保存 / 直接截屏 ---- */
const IS_WECHAT = /MicroMessenger/i.test(navigator.userAgent);

function openPosterZoom(dataUrl) {
  $('posterZoomImg').src = dataUrl;
  const z = $('posterZoom');
  z.hidden = false;
  requestAnimationFrame(() => z.classList.add('is-on'));
}
$('posterZoom').addEventListener('click', () => {
  const z = $('posterZoom');
  z.classList.remove('is-on');
  setTimeout(() => { z.hidden = true; $('posterZoomImg').src = ''; }, 220);
});

$('btnSavePoster').addEventListener('click', () => {
  if (!posterCanvas) return;
  if (IS_WECHAT) {
    openPosterZoom(posterCanvas.toDataURL('image/jpeg', 0.92));
    toast('长按图片可保存到相册，不方便就截屏', 3200);
    return;
  }
  posterCanvas.toBlob(blob => {
    if (!blob) { toast('保存失败，试试长按图片'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'christmas-tree.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, 'image/png');
});

$('btnClosePoster').addEventListener('click', () => {
  $('posterSheet').classList.remove('is-on');
});

/* ---- 制造全新树：部署提示词 ----
 * GitHub 仓库地址为占位符：项目完工把 xtree 推上公开仓库后，替换 DEPLOY_REPO_URL 即可。 */
const DEPLOY_REPO_URL = 'https://github.com/Ye-czwk/xtree-christmas';
const DEPLOY_PROMPT_TEXT = [
  '请帮我部署一棵属于我自己的圣诞树网站（同款模板：纯静态网页 + WorkBuddy 云数据库）。',
  '',
  '【源码】',
  'GitHub 仓库：' + DEPLOY_REPO_URL,
  '（如果链接无法访问，请让用户从该仓库下载 zip 并解压到当前工作区，使用其中的 xtree/ 目录）',
  '',
  '【请按顺序完成】',
  '1. 把 xtree/ 目录发布成一个新的静态网站（创建应用，部署目录为 xtree/）。',
  '2. 给这个应用开通云服务，使用其中的云数据库，并逐条执行以下 SQL：',
  '   create table if not exists public.photos (id bigserial primary key, created_at timestamptz not null default now(), uploader text, message text, status text not null default \'pending\', img text not null);',
  '   grant select, insert, update, delete on public.photos to anon, authenticated;',
  '   grant usage, select on sequence public.photos_id_seq to anon, authenticated;',
  '   alter table public.photos enable row level security;',
  '   create policy "photos_anon_select" on public.photos for select to anon, authenticated using (true);',
  '   create policy "photos_anon_insert" on public.photos for insert to anon, authenticated with check (status = \'pending\');',
  '   create policy "photos_anon_update" on public.photos for update to anon, authenticated using (true) with check (true);',
  '   create policy "photos_anon_delete" on public.photos for delete to anon, authenticated using (true);',
  '3. 打开 xtree/photo-store.js，把 ENDPOINT 改成新应用的域名（https://新应用域名），把 PUBLISHABLE_KEY 改成新应用开通云服务后拿到的 publishableKey。',
  '4. 打开 xtree/js/main.js，把顶部 CONFIG.shareUrl 改成新应用的访问链接（带 sharecode 参数）。',
  '5. 重新发布这个静态网站。',
  '6. 校验：打开新链接能看到圣诞树；上传一张照片，打开 新链接域名/admin.html（默认口令 xtree1225；建议在 admin.html 里把 PASS_HASH 换成你自己口令的 SHA-256 哈希）点「通过」后刷新，照片应出现在树上。',
  '7. 完成后告诉我：我的圣诞树链接、审核后台地址（admin.html），以及默认管理口令。',
  '',
  '注意：',
  '- 过程中出现开通云服务、发布网站等确认框时请提示用户点确认，这是正常步骤。',
  '- 如果当前环境没有「发布静态网站 / 开通云服务」的能力，请直接停手，告诉我改用 WorkBuddy 来做。',
  '- 素材照片不在仓库里（xtree/assets/photos/ 为空）：请自行准备 10 张 800px 左右的竖版照片命名为 photo1.jpg ~ photo10.jpg 放入该目录（或让用户手机发给你）；缺这些文件时内置素材位会显示为空卡。',
  '- 除上面列出的配置项外，不要修改功能代码。',
].join('\n');

$('btnNewTree').addEventListener('click', () => {
  $('deployPrompt').value = DEPLOY_PROMPT_TEXT;
  $('deploySheet').classList.add('is-on');
});
$('btnCloseDeploy').addEventListener('click', () => {
  $('deploySheet').classList.remove('is-on');
});
$('btnCopyPrompt').addEventListener('click', async () => {
  const btn = $('btnCopyPrompt');
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(DEPLOY_PROMPT_TEXT);
      ok = true;
    }
  } catch (e) { /* 回退手动复制 */ }
  if (!ok) {
    const ta = $('deployPrompt');
    ta.focus(); ta.select();
    try { ok = document.execCommand('copy'); } catch (e2) {}
  }
  if (ok) {
    btn.textContent = '已复制 ✓';
    toast('提示词已复制，发给你的 AI 助手吧', 2600);
    setTimeout(() => { btn.textContent = '复制提示词'; }, 1800);
  } else {
    toast('复制失败，请长按文本框全选后手动复制', 3000);
  }
});

/* ------------------------------------------------------------
 * 14. 上传（两步式）：选图压缩暂存 → 填名字/祝福 → 点「提交审核」
 *     照片不直接上树：进 pending 队列，审核页通过后下次加载显示。
 * ------------------------------------------------------------ */
const UP = { staged: null, name: '' };   // 已压缩待提交的照片

function resetUploadUI() {
  UP.staged = null;
  UP.name = '';
  $('btnSubmitUpload').hidden = true;
  $('btnSubmitUpload').disabled = false;
}

$('btnUpload').addEventListener('click', () => {
  $('uploadSheet').classList.add('is-on');
});
$('btnCloseUpload').addEventListener('click', () => {
  $('uploadSheet').classList.remove('is-on');
  resetUploadUI();
  $('uploadState').textContent = '';
});
$('fileInput').addEventListener('change', e => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  if (!/^image\/(jpeg|png)$/.test(f.type)) { toast('只支持 JPG / PNG 图片', 3200); e.target.value = ''; return; }
  const mb = f.size / 1048576;
  if (mb > 8) { toast('图片太大（' + mb.toFixed(1) + 'MB），请选 8MB 以内的', 3200); e.target.value = ''; return; }
  $('uploadState').textContent = '正在压缩…';
  $('btnSubmitUpload').hidden = true;

  const img = new Image();
  const url = URL.createObjectURL(f);
  img.onload = () => {
    URL.revokeObjectURL(url);
    // canvas 压缩：最长边 ≤1080px，JPEG 0.82 —— 5MB 原图压到 200~350KB
    const MAXD = 1080;
    const scale = Math.min(1, MAXD / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(img.naturalWidth * scale));
    cv.height = Math.max(1, Math.round(img.naturalHeight * scale));
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    UP.staged = cv.toDataURL('image/jpeg', 0.82);
    UP.name = f.name;
    $('uploadState').textContent =
      '已选择：' + f.name + '（压缩后 ' + Math.round(UP.staged.length / 1024) + 'KB），填好名字/祝福后点下方「提交审核」';
    $('btnSubmitUpload').hidden = false;
    e.target.value = '';   // 清掉以便重选同一张
  };
  img.onerror = () => { URL.revokeObjectURL(url); $('uploadState').textContent = '图片读取失败，请换一张试试'; };
  img.src = url;
});
$('btnSubmitUpload').addEventListener('click', () => {
  if (!UP.staged || $('btnSubmitUpload').disabled) return;
  if (!window.XTreePhotoStore) { $('uploadState').textContent = '存储模块未加载，请刷新页面'; return; }
  $('btnSubmitUpload').disabled = true;
  $('uploadState').textContent = '正在提交…';
  window.XTreePhotoStore
    .addPending(UP.staged, $('uploaderName') && $('uploaderName').value.trim(), $('uploadMsg') && $('uploadMsg').value.trim())
    .then(() => {
      $('uploadState').textContent = '已提交审核 ✓';
      toast('已提交，审核通过后所有设备刷新都能看到', 4200);
      if ($('uploaderName')) $('uploaderName').value = '';
      if ($('uploadMsg')) $('uploadMsg').value = '';
      resetUploadUI();
      setTimeout(() => $('uploadSheet').classList.remove('is-on'), 1200);
    })
    .catch(err => {
      $('btnSubmitUpload').disabled = false;
      $('uploadState').textContent = '提交失败：' + ((err && err.message) || '网络异常，稍后再试');
    });
});

/* ------------------------------------------------------------
 * 15. toast
 * ---------------------------------------------------------- */
let toastTimer = 0;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), ms);
}

/* ------------------------------------------------------------
 * 16. 主循环
 * ---------------------------------------------------------- */
const clock = new THREE.Clock();
let fpsFrames = 0, fpsTime = 0, fpsShown = 0;
const fpsEl = $('fps');

/* 动态渲染分辨率：双向自适应——跑不满 42 帧自动降，稳定 52+ 帧逐步升回，帧率与清晰度兼顾。
 * 降阈值 42 / 升阈值 52 之间留 10fps 滞回带，避免来回抖动；开场 12 秒不介入（入场本来就重）。 */
const DPR_STEPS = [2.0, 1.5, 1.25, 1.0, 0.8];
let dprLevel = 0, lowStreak = 0, hiStreak = 0, dprWarm = 16;   // 每 0.5s 评估一次 → 16 次为 8s（开场 7s + 1s 余量）
function applyDpr() {
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, DPR_STEPS[dprLevel]));
  console.log('[perf] 渲染分辨率调整为 ' + DPR_STEPS[dprLevel] + 'x');
}
function adaptDpr() {
  if (dprWarm > 0) { dprWarm--; return; }
  if (fpsShown < 42 && dprLevel < DPR_STEPS.length - 1) {
    hiStreak = 0;
    if (++lowStreak >= 4) {           // 连续 2s 低帧 → 降一级
      dprLevel++; applyDpr(); lowStreak = 0;
    }
  } else if (fpsShown >= 52 && dprLevel > 0) {
    lowStreak = 0;
    if (++hiStreak >= 16) {           // 连续 8s 高帧 → 升一级（换清晰度）
      dprLevel--; applyDpr(); hiStreak = 0;
    }
  } else {
    lowStreak = 0; hiStreak = 0;
  }
}

/* 回前台：重置统计窗口 + 给 3 秒缓冲，避免恢复瞬间的脏数据参与降/升档判定 */
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    fpsFrames = 0; fpsTime = 0;
    dprWarm = Math.max(dprWarm, 6);
  }
});

function finishIntro() {
  S.phase = 'ready';
  S.t = INTRO_DUR;
  S.growth = 1;
  uniforms.uGrowth.value = 1;
  trunkBase = 1;
  trunkMat.opacity = 1;
  ornaments.forEach(o => { o.obj.scale.setScalar(1); o.obj.visible = true; });
  GROUND_MAT.uniforms.uAppear.value = 0.15;
  groundShadow.material.opacity = 0.9;
  gifts.forEach(g => { g.scale.setScalar(1); g.visible = true; });
  if (!starLanded) {
    starLanded = true;
    treeGroup.add(starWrap);
    starWrap.position.set(0, STAR_LOCAL_Y, 0);
  }
  starWrap.rotation.set(0, S.az, 0);
  starWrap.scale.setScalar(1);
  starMesh.material.opacity = 1;
  S.az = 0;
  camDist = CAM.distTree;
  bgEl.style.opacity = 1;
  document.body.classList.remove('intro');
  $('btnSkip').classList.add('is-off');
  showHint();
}

let hintTimer = 0;
function showHint() {
  const hintText = $('hintText');
  hintText.textContent = IS_COARSE
    ? '双指张开 → 粒子云　·　双指合拢 → 圣诞树'
    : '滚轮缩放切换形态　·　拖动旋转　·　长按加速';
  $('hint').classList.remove('is-off');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => $('hint').classList.add('is-off'), 9000);
}

const IS_COARSE = window.matchMedia('(pointer: coarse)').matches;

function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock.getDelta(), 0.05);

  // —— 入场
  if (S.phase === 'intro') {
    if (!FROZEN) S.t += dt;
    updateIntro(S.t);
    if (S.t >= INTRO_DUR) finishIntro();
  } else {
    // —— 形态过渡：缓动逼近目标（约 0.8s）
    S.morph = damp(S.morph, S.morphTarget, 4.6, dt);
    camDist = damp(camDist, lerp(CAM.distTree, CAM.distCloud, S.morph), 4.6, dt);
    applyViewOffset(frameEl.clientWidth || 1, frameEl.clientHeight || 1);
  }

  // —— 长按加速
  S.accel = damp(S.accel, S.accelTarget, 6, dt);

  // —— 粒子云自转（树形态转速归零，随形变平滑减速）
  S.spin += dt * (0.052 + 0.17 * S.morph + 1.0 * S.accel * S.morph);   // 树形态也慢慢转
  treeGroup.rotation.y = S.spin;

  uniforms.uMorph.value = S.morph;
  uniforms.uTime.value += dt;

  // 背景不跟着推的话，"拉近"只发生在 3D 里，看不出全局推镜
  const bgScale = (1 + 0.16 * S.morph).toFixed(4);
  bgEl.style.transform = `scale(${bgScale})`;
  backdropEl.style.transform = `scale(${bgScale})`;

  const propFade = 1 - smoothstep(0.30, 0.85, S.morph);
  trunkMat.opacity = trunkBase * propFade;   // 累乘会让树干在去过一次云形态后永久消失
  trunkGroup.visible = propFade > 0.02;
  groundShadow.material.opacity = 0.9 * propFade;
  const giftsVisible = propFade > 0.02;
  for (const m of giftMats) { m.transparent = true; m.opacity = propFade; }
  for (const g of gifts) g.visible = giftsVisible;   // 透明但仍在写深度 = 黑方块，必须整体藏掉

  placeCamera();

  // 树顶星始终朝向相机
  if (starLanded && S.phase === 'ready') {
    starWrap.rotation.set(0, S.az - treeGroup.rotation.y, 0);   // 入场结束后才接管，否则会覆盖掉横转
    const fade = 1 - smoothstep(0.30, 0.85, S.morph);
    starGlow.material.opacity = (0.75 + 0.12 * Math.sin(clock.elapsedTime * 2.1)) * fade;
    starMesh.material.opacity = fade;
    starMesh.visible = fade > 0.02;
  }

  // 云形态下挂件整体放大，否则相机拉近后还是太小、点不准
  if (S.phase === 'ready') {
    const osc = 1 + 0.22 * S.morph;
    // 云形态下挂件浮到粒子前面，否则会被几万个点淹没、根本点不到
    const inCloud = S.morph > 0.55;
    for (const o of ornaments) {
      o.obj.scale.setScalar(osc);
      o.obj.position.lerpVectors(o.obj.userData.treePos, o.obj.userData.cloudPos, S.morph);
    }
    for (const m of ornMats) m.depthTest = !inCloud;
  }

  // 可点装饰物的金环呼吸 + 底晕脉动，提示"这里能点"（纯装饰球没有这套待遇）
  const pulse = 0.52 + 0.20 * Math.sin(clock.elapsedTime * 2.4);
  for (const g of decorRoots) {
    if (g.userData.halo) g.userData.halo.material.opacity = pulse * (0.55 + 0.45 * S.morph);
    if (g.userData.glow) g.userData.glow.material.opacity = 0.20 + 0.10 * Math.sin(clock.elapsedTime * 2.4);
  }

  updateHungPhotos();
  renderer.render(scene, camera);

  // —— FPS（统计实际绘制帧）
  fpsFrames++;
  fpsTime += dt;
  if (dt > 0.25) {
    // 切后台/锁屏回来的巨型 dt 会把窗口 FPS 算成 0，误触降档（v79 偶发马赛克的根因）——脏帧直接丢弃
    fpsFrames = 0; fpsTime = 0;
  } else if (fpsTime >= 0.5) {
    fpsShown = Math.round(fpsFrames / fpsTime);
    fpsEl.textContent = fpsShown + ' FPS';
    fpsFrames = 0; fpsTime = 0;
    adaptDpr();
  }
}

/* ------------------------------------------------------------
 * 17. 启动
 * ---------------------------------------------------------- */
const params = new URLSearchParams(location.search);
const FROZEN = params.has('freeze');

function boot() {
  try {
    layout();
    buildPhotoSet();
    sizePhotos();
    placeCamera();
    document.body.classList.add('intro');
    if (params.has('failrender')) throw new Error('模拟渲染失败（QA 钩子）');
    renderer.render(scene, camera);   // 首帧：着色器在这里编译，X5 等内核最容易在这抛
    tick();
    window.__bootOK = true;           // 手势延迟启动（2.2s 后）据此判断要不要请求摄像头
  } catch (err) {
    // 启动中断：照片已创建但从未定位（默认已隐藏），把跳过按钮和照片层收掉，
    // 亮出可读的错误信息——宁可丑，不可黑屏无声
    document.body.classList.add('intro');
    if (typeof photoLayer !== 'undefined' && photoLayer) photoLayer.style.display = 'none';
    const skip = $('btnSkip'); if (skip) skip.classList.add('is-off');
    const inWechat = /MicroMessenger/i.test(navigator.userAgent);
    showFatal('渲染启动失败：' + (err && err.message || err) +
      (inWechat ? '\n微信内置浏览器兼容性差，请点右上角 ··· → 在系统浏览器打开' : '\n请截图发给开发者'));
    return;
  }

  // —— 调试入口（不影响正常访问）
  if (params.has('t')) {
    const t = parseFloat(params.get('t'));
    if (t >= INTRO_DUR) finishIntro();
    else { S.t = t; updateIntro(t); }
  }
  if (params.has('nointro')) finishIntro();
  if (params.has('m') && parseFloat(params.get('m')) > 0.5) {
    finishIntro();
    S.morph = 1; S.morphTarget = 1;
    camDist = CAM.distCloud;
  }
  if (params.has('open')) {
    finishIntro();
    S.morph = 1; S.morphTarget = 1; camDist = CAM.distCloud;
    setTimeout(() => openPhoto(decorRoots[0]), 700);
  }
  if (params.has('poster')) {
    finishIntro();
    S.morph = 1; S.morphTarget = 1; camDist = CAM.distCloud;
    photos.forEach(p => p.opened = true);
    setTimeout(() => $('btnPoster').click(), 600);
  }
}

/* 竖屏侧显（applyForcedLayout 把画面转 90°）。首次进入侧显时
 * 提示「请横置」约 1 秒帮助感知，随后淡出让位给画面（一次性）。
 * 横置遮罩 DOM 保留；iOS 无法锁横屏，侧显就是它的答案。 */
let flHintDone = false;

function checkOrientation() {
  const rot = $('rotate');
  if (flOn && !flHintDone) {
    flHintDone = true;
    $('btnLockLand').hidden = true;   // 画面已横，按钮没有存在意义了
    rot.classList.add('is-on');
    setTimeout(() => rot.classList.add('is-leaving'), 700);
    setTimeout(() => rot.classList.remove('is-on', 'is-leaving'), 1150);
  } else if (!flOn) {
    rot.classList.remove('is-on', 'is-leaving');
  }
}

/* 默认横屏：全屏 + 横屏锁定（Screen Orientation API）。
 * 浏览器规定必须由用户手势触发，无法"打开就自动横屏"，所以策略是：
 *  - 竖屏状态下第一次点屏幕 → 自动 requestFullscreen + lock('landscape')（可绕过系统的自动旋转开关）
 *  - 竖屏遮罩上留显式按钮兜底
 *  - iOS Safari 两个 API 都不支持 → 按钮隐藏，只能靠提示横置 */
const lockSupported = !!(screen.orientation && typeof screen.orientation.lock === 'function');

function tryLockLandscape() {
  if (!lockSupported) return;
  const { w, h } = viewportSize();
  if (h <= w) return; // 已经横屏，不突然跳全屏
  const el = document.documentElement;
  const lock = () => { try { screen.orientation.lock('landscape').catch(() => {}); } catch (e) {} };
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    lock();
  } else if (el.requestFullscreen) {
    el.requestFullscreen().then(lock).catch(() => {});
  } else if (el.webkitRequestFullscreen) {
    el.webkitRequestFullscreen();
    lock();
  }
}
window.addEventListener('pointerdown', tryLockLandscape, { passive: true });
$('btnLockLand').addEventListener('click', e => { e.stopPropagation(); tryLockLandscape(); });
if (!lockSupported) $('btnLockLand').hidden = true;

window.addEventListener('resize', fit);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fit);
  window.visualViewport.addEventListener('scroll', fit);
}
if (screen.orientation && screen.orientation.addEventListener) {
  screen.orientation.addEventListener('change', fit);
}
// 微信 X5 旋转后常常不派发 resize，用多档延迟 + 轮询兜底
[80, 260, 600].forEach(d => window.addEventListener('orientationchange', () => setTimeout(fit, d)));
setInterval(fit, 500);
fit();

/* ------------------------------------------------------------
 * 手势识别（MediaPipe HandLandmarker，本地 Worker）
 * 需求 §3.2：只认张掌→云、握拳→树；openness = 四指尖平均距离 /
 * 掌根尺度 > 1.55，连续 4 帧确认；已在目标形态不响应。
 * §9 坑位：推理在 Worker（classic bundle + CPU delegate）、
 * 摄像头 320×240 降采样零拷贝、80ms 节流 + 忙标记。
 * 视频只采集不显示（无预览小窗），识别结果通过形态变化 + toast 反馈。
 * ---------------------------------------------------------- */
const GESTURE = {
  on: false, mpReady: false, busy: false, lastT: 0,
  gesture: 'none', stable: 0,
  worker: null, video: null,
};

function gDist(a, b) { const dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); }

/* 手势指示 HUD（圣诞手套）：未识别到手(none) / 张开(open) / 握拳(fist)。
 * 抽象图形，不显示摄像头画面；只在状态变化时改 DOM。 */
const ghEl = $('gestureHud');
let ghKey = '';
function refreshGestureHud() {
  let key, cls;
  if (!GESTURE.on || !GESTURE.mpReady) {
    key = 'off'; cls = 'is-off';
  } else {
    const g = GESTURE.gesture;                        // none | open | fist
    const confirmed = g !== 'none' && GESTURE.stable >= 3;   // 连续帧确认前显示半透明过渡态
    if (g === 'none') { key = 'none'; cls = 'is-none'; }
    else {
      key = confirmed ? g : 'pending-' + g;
      cls = (g === 'open' ? 'on-open' : 'on-fist') + (confirmed ? '' : ' is-pending');
    }
  }
  if (key === ghKey) return;
  const prev = ghKey;
  ghKey = key;
  ghEl.className = cls;
  if ((key === 'open' || key === 'fist') && prev !== key) {   // 确认态切换时弹一下
    ghEl.classList.add('pop');
    setTimeout(() => { if (ghKey === key) ghEl.classList.remove('pop'); }, 320);
  }
}

function analyzeGesture(lms) {
  if (!lms) { GESTURE.gesture = 'none'; GESTURE.stable = 0; refreshGestureHud(); return; }

  // openness = 四指尖到腕平均距离 / 掌根尺度（文档 §3.2 公式）
  const wrist = lms[0];
  const d = i => gDist(lms[i], wrist);
  const palm = (d(0) + d(5) + d(17)) / 3;
  const tipAvg = (d(8) + d(12) + d(16) + d(20)) / 4;
  const openness = tipAvg / Math.max(palm, 0.01);
  const gest = openness > 1.55 ? 'open' : 'fist';
  if (gest === GESTURE.gesture) GESTURE.stable = Math.min(GESTURE.stable + 1, 10);
  else { GESTURE.gesture = gest; GESTURE.stable = 0; refreshGestureHud(); return; }
  // 连续 4 帧确认；入场动画期间不响应；已在目标形态不响应
  if (GESTURE.stable === 4 && S.phase === 'ready') {
    if (gest === 'open' && S.morphTarget < 0.5) setMorph(1);
    else if (gest === 'fist' && S.morphTarget > 0.5) setMorph(0);
  }
  refreshGestureHud();
}

function pumpHands() {
  if (!GESTURE.on) return;
  requestAnimationFrame(pumpHands);
  const video = GESTURE.video;
  if (!GESTURE.mpReady || !video || video.readyState < 2 || GESTURE.busy) return;
  const now = performance.now();
  if (now - GESTURE.lastT < 80) return;
  GESTURE.lastT = now;
  // busy 必须在异步取帧前就置位：createImageBitmap 是异步的，
  // 等它完成再置位的话，80ms 节流窗口内会重复投帧
  GESTURE.busy = true;
  createImageBitmap(video, 0, 0, video.videoWidth, video.videoHeight,
    { resizeWidth: 320, resizeHeight: 240, resizeQuality: 'low' })
    .then(bitmap => {
      GESTURE.worker.postMessage({ type: 'frame', bitmap, ts: now }, [bitmap]);
    })
    .catch(() => { GESTURE.busy = false; });
}

async function startGesture() {
  if (GESTURE.on) return;
  const hasUMG = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  if (!hasUMG) { toast('当前浏览器不支持摄像头，手势不可用', 3600); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false
    });
    let video;
    try {
      video = $('cam');
      video.srcObject = stream;
      await video.play();
    } catch (err) {
      stream.getTracks().forEach(t => t.stop());   // 释放摄像头，别留红灯
      toast('摄像头被系统拦截，手势不可用；触屏操作不受影响', 4600);
      return;
    }
    GESTURE.video = video;
    GESTURE.worker = new Worker('gesture-worker.js?v=59');
    // 摄像头资源的统一回收：Worker 起不来或模型加载失败时调用，
    // 否则摄像头指示灯常亮、白白占着设备
    const releaseCam = () => {
      try { video.srcObject = null; } catch (e2) {}
      stream.getTracks().forEach(t => t.stop());
    };
    GESTURE.worker.onmessage = e => {
      const m = e.data || {};
      if (m.type === 'ready') { GESTURE.mpReady = true; GESTURE.busy = false; refreshGestureHud(); requestAnimationFrame(pumpHands); }
      else if (m.type === 'result') { GESTURE.busy = false; analyzeGesture(m.landmarks); }
      else if (m.type === 'detectError') { GESTURE.busy = false; }
      else if (m.type === 'error') {
        releaseCam();
        GESTURE.on = false;
        refreshGestureHud();
        toast('手势模型加载失败：' + String(m.message || '').slice(0, 60), 4200);
      }
    };
    GESTURE.worker.onerror = () => {
      GESTURE.busy = false;
      releaseCam();
      GESTURE.on = false;
      refreshGestureHud();
      toast('手势 Worker 启动失败，手势不可用；触屏操作不受影响', 3600);
    };
    const modelUrl = new URL('assets/hand_landmarker.task', location.href).href;
    GESTURE.worker.postMessage({ type: 'init', modelUrl });
    GESTURE.on = true;
  } catch (err) {
    // 拒绝授权/微信拿不到摄像头：引导去系统浏览器（文档 §9），触屏不受影响
    const inWechat = /MicroMessenger/i.test(navigator.userAgent);
    toast(inWechat
      ? '摄像头不可用：点右上角 ··· → 在系统浏览器打开后可玩手势'
      : '摄像头未授权，手势不可用；触屏操作不受影响', 4600);
  }
}

if (CONFIG.gestureEnabled) {
  // 用户拍板"进页面就请求"，但错开首帧：摄像头 + 14MB 模型 + wasm 编译挤在
  // 首帧渲染同时进行，X5 内核内存压力下可能导致 WebGL 上下文被系统回收
  setTimeout(() => {
    if (!window.__bootOK) return;   // 渲染启动已失败（错误横幅在展示）：别再弹摄像头授权添乱
    try { startGesture(); } catch (e) { /* startGesture 内部已兜底 */ }
  }, 2200);
}

// 渲染上下文被系统回收（低端机/内存压力）：亮错误横幅并给一键刷新
canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  showFatal('WebGL 渲染被系统中断（内存不足）。点击刷新页面恢复\n手机可先关闭其他后台应用');
  const bar = document.getElementById('fatalBar');
  if (bar) {
    bar.style.cursor = 'pointer';
    bar.onclick = () => location.reload();
  }
});

applySubtreeUI();
boot();

// QA 钩子（不影响正常使用）
window.__DBG = { THREE, scene, camera, renderer, S, uniforms, treeGroup, points, photos, CAM };
