/**
 * 倍速播放注入脚本（主窗口 preload）
 *
 * 前端是独立 submodule，且播放器基于 Howler.js（html5: true）：
 *   window.Howler._howls        —— 所有已创建的 Howl 实例
 *   window.threadPlayer.currentHowl —— 当前曲目
 *   howl.rate(value)            —— Howler 官方调速 API，会同步内部 _rate 与 audio 节点
 *
 * 策略：
 *   1. 调 howl.rate(rate) 让 Howler 内部状态、MediaSession 进度保持一致；
 *   2. 拦截 HTMLMediaElement.prototype.playbackRate 与 play()，
 *      让切歌时新建的 audio 节点（Howler 用 new Audio()，不在 DOM 里）也自动跟随。
 */
const { ipcRenderer } = require("electron");

const CHANNEL = {
  getState: "playbackRate:getState",
  set: "playbackRate:set",
  step: "playbackRate:step",
  changed: "playbackRate:changed",
};

const FALLBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3];
const HOST_ID = "l1-playback-rate";
const MENU_ID = "l1-playback-rate-menu";
// preload 若在同一 window 被重复执行，靠这个标记保证只初始化一次
const INIT_FLAG = "__l1PlaybackRateInited";

function formatRate(rate) {
  return `${Number.isInteger(rate) ? rate.toFixed(1) : rate}×`;
}

let rateOptions = FALLBACK_RATES.map((value) => ({
  value,
  label: formatRate(value),
}));
let currentRate = 1;
let container = null;
let button = null;
let menu = null;
let lastWheelAt = 0;

/* ------------------------------ 音频层 ------------------------------ */

const mediaProto =
  typeof HTMLMediaElement !== "undefined" ? HTMLMediaElement.prototype : null;
const rateDescriptor =
  mediaProto && Object.getOwnPropertyDescriptor(mediaProto, "playbackRate");
let internalWrite = false;

function writeRate(el, rate) {
  internalWrite = true;
  try {
    el.playbackRate = rate;
    // Chromium 默认保持音调；显式设置避免倍速时变声
    if ("preservesPitch" in el) el.preservesPitch = true;
  } catch (err) {
    // 元素未就绪/已卸载时忽略
  } finally {
    internalWrite = false;
  }
}

function syncHowler() {
  const howls = window.Howler?._howls;
  if (Array.isArray(howls)) {
    for (const howl of howls) {
      try {
        if (
          howl &&
          typeof howl.rate === "function" &&
          howl.rate() !== currentRate
        ) {
          howl.rate(currentRate);
        }
      } catch (err) {
        // 单个 Howl 状态异常不影响其他实例
      }
    }
  }
  const currentHowl = window.threadPlayer?.currentHowl;
  if (currentHowl && typeof currentHowl.rate === "function") {
    try {
      if (currentHowl.rate() !== currentRate) currentHowl.rate(currentRate);
    } catch (err) {
      // 切歌间隙 currentHowl 可能尚未就绪
    }
  }
}

function applyRate() {
  syncHowler();
  if (typeof document === "undefined" || !document.querySelectorAll) return;
  for (const el of document.querySelectorAll("audio, video")) {
    try {
      if (el.playbackRate !== currentRate) writeRate(el, currentRate);
    } catch (err) {
      // 忽略单个异常节点
    }
  }
}

if (mediaProto) {
  // 任何外部赋值（含 Howler 自己）都重定向到当前倍速，内部写入除外
  if (rateDescriptor?.get && rateDescriptor?.set) {
    Object.defineProperty(mediaProto, "playbackRate", {
      configurable: true,
      enumerable: rateDescriptor.enumerable,
      get() {
        return rateDescriptor.get.call(this);
      },
      set(value) {
        const target = internalWrite ? value : currentRate;
        try {
          rateDescriptor.set.call(this, target);
        } catch (err) {
          // 非法速率由外部传入时忽略
        }
      },
    });
  }

  const nativePlay = mediaProto.play;
  mediaProto.play = function (...args) {
    try {
      return nativePlay.apply(this, args);
    } finally {
      // Howler 在 play() 中可能按 _rate 重设节点，播放开始后统一覆盖
      try {
        applyRate();
      } catch (err) {
        // 兜底逻辑异常不得影响正常播放
      }
    }
  };
}

/* -------------------------------- UI -------------------------------- */

const HOST_STYLE =
  "position:relative;display:inline-flex;align-items:center;margin-left:8px;" +
  "font-family:-apple-system,BlinkMacSystemFont,'Microsoft YaHei',sans-serif;" +
  "font-size:12px;line-height:1;user-select:none;-webkit-app-region:no-drag;";
const BUTTON_STYLE =
  "min-width:46px;height:24px;padding:0 6px;border-radius:5px;cursor:pointer;" +
  "border:1px solid rgba(127,127,127,.55);background:rgba(127,127,127,.10);" +
  "color:inherit;font-size:12px;font-weight:600;letter-spacing:.2px;" +
  "white-space:nowrap;-webkit-app-region:no-drag;";
// 菜单挂到 body 并 fixed 定位，避免被控制栏的 overflow / transform 裁剪
const MENU_STYLE =
  "position:fixed;min-width:108px;padding:6px;" +
  "display:none;border-radius:8px;background:rgba(28,28,30,.96);" +
  "border:1px solid rgba(255,255,255,.12);box-shadow:0 8px 24px rgba(0,0,0,.35);" +
  "color:#f5f5f5;z-index:2147483000;-webkit-app-region:no-drag;";
const ITEM_STYLE =
  "padding:7px 10px;border-radius:5px;cursor:pointer;white-space:nowrap;" +
  "font-size:12px;text-align:center;-webkit-app-region:no-drag;";

function updateButton() {
  if (!button) return;
  button.textContent = formatRate(currentRate);
  const active = currentRate !== 1;
  button.style.borderColor = active ? "#f0663a" : "rgba(127,127,127,.55)";
  button.style.color = active ? "#f0663a" : "inherit";
}

function markActive() {
  if (!menu) return;
  for (const item of menu.children) {
    const active = Number(item.dataset.rate) === currentRate;
    item.style.background = active ? "rgba(255,255,255,.16)" : "transparent";
    item.style.color = active ? "#ffb37a" : "#f5f5f5";
    item.style.fontWeight = active ? "700" : "400";
  }
}

function renderMenu() {
  if (!menu) return;
  menu.textContent = "";
  for (const option of rateOptions) {
    const item = document.createElement("div");
    item.dataset.rate = String(option.value);
    item.textContent =
      option.value === 1 ? `${option.label} 正常` : option.label;
    item.style.cssText = ITEM_STYLE;
    item.addEventListener("mouseenter", () => {
      if (Number(item.dataset.rate) !== currentRate) {
        item.style.background = "rgba(255,255,255,.09)";
      }
    });
    item.addEventListener("mouseleave", () => {
      if (Number(item.dataset.rate) !== currentRate) {
        item.style.background = "transparent";
      }
    });
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      ipcRenderer.send(CHANNEL.set, option.value);
      closeMenu();
    });
    menu.appendChild(item);
  }
  markActive();
}

function closeMenu() {
  if (menu) menu.style.display = "none";
}

function openMenu() {
  if (!menu || !button) return;
  const rect = button.getBoundingClientRect();
  // 相对视口定位到按钮正上方，右下角与按钮右侧对齐
  menu.style.right = `${Math.max(
    8,
    Math.round(window.innerWidth - rect.right)
  )}px`;
  menu.style.bottom = `${Math.max(
    8,
    Math.round(window.innerHeight - rect.top + 8)
  )}px`;
  menu.style.display = "block";
}

function toggleMenu() {
  if (!menu) return;
  if (menu.style.display === "none") openMenu();
  else closeMenu();
}

function findAnchor() {
  // listen1.html 内含多套皮肤模板，只挂载到当前可见的控制栏
  for (const el of document.querySelectorAll(".right-control")) {
    if (el.getClientRects && el.getClientRects().length > 0) return el;
  }
  return null;
}

/**
 * Angular 的 ng-if / ng-include transclude 会 cloneNode 模板内的节点，
 * cloneNode 不复制事件监听，会留下一个点不动的重复按钮。
 * 这里只保留自己持有的两个节点，其余副本一律删除。
 */
function pruneDuplicates() {
  for (const el of document.querySelectorAll(`#${HOST_ID}`)) {
    if (el !== container) el.remove();
  }
  for (const el of document.querySelectorAll(`#${MENU_ID}`)) {
    if (el !== menu) el.remove();
  }
}

function mount() {
  if (!container) return;
  pruneDuplicates();
  if (!menu.isConnected) {
    (document.body || document.documentElement).appendChild(menu);
  }
  if (container.isConnected) return;
  const anchor = findAnchor();
  if (anchor) {
    container.style.cssText = HOST_STYLE;
    anchor.appendChild(container);
  } else {
    // 控制栏尚未渲染时降级为悬浮按钮
    container.style.cssText =
      HOST_STYLE + "position:fixed;right:16px;bottom:92px;z-index:2147483000;";
    (document.body || document.documentElement).appendChild(container);
  }
}

function buildUI() {
  container = document.createElement("div");
  container.id = HOST_ID;
  container.style.cssText = HOST_STYLE;

  button = document.createElement("button");
  button.type = "button";
  button.style.cssText = BUTTON_STYLE;
  button.title = "播放倍速：点击选择 · 滚轮调节 · 右键恢复 1.0×";
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleMenu();
  });
  button.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    ipcRenderer.send(CHANNEL.step, "reset");
    closeMenu();
  });

  menu = document.createElement("div");
  menu.id = MENU_ID;
  menu.style.cssText = MENU_STYLE;

  container.appendChild(button);
  container.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const now = Date.now();
      if (now - lastWheelAt < 120) return;
      lastWheelAt = now;
      ipcRenderer.send(CHANNEL.step, event.deltaY < 0 ? 1 : -1);
    },
    { passive: false }
  );

  renderMenu();
  updateButton();
  mount();
}

function onKeyDown(event) {
  if (event.key === "Escape") {
    closeMenu();
    return;
  }
  if (!(event.ctrlKey || event.metaKey) || !event.altKey) return;
  let payload = null;
  if (event.key === "[" || event.code === "BracketLeft") payload = -1;
  else if (event.key === "]" || event.code === "BracketRight") payload = 1;
  else if (event.key === "0" || event.code === "Digit0") payload = "reset";
  if (payload === null) return;
  event.preventDefault();
  event.stopPropagation();
  ipcRenderer.send(CHANNEL.step, payload);
}

function onDocumentClick(event) {
  if (
    menu &&
    menu.style.display !== "none" &&
    !container.contains(event.target) &&
    !menu.contains(event.target)
  ) {
    closeMenu();
  }
}

function init() {
  if (container) return;
  buildUI();
  updateButton();

  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("click", onDocumentClick, true);
  window.addEventListener("resize", closeMenu);

  // Angular 重渲染/克隆控制栏时：清理副本，节点被移除则自动挂回
  const observer = new MutationObserver(() => {
    pruneDuplicates();
    if (!container.isConnected || !menu.isConnected) mount();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  // 低频兜底：覆盖 Howler 在 seek/重载后重设速率等情况
  setInterval(applyRate, 2000);

  ipcRenderer.on(CHANNEL.changed, (event, rate) => {
    if (!Number.isFinite(rate) || rate <= 0) return;
    currentRate = rate;
    applyRate();
    updateButton();
    markActive();
  });

  ipcRenderer
    .invoke(CHANNEL.getState)
    .then((state) => {
      if (!state) return;
      if (Array.isArray(state.rates) && state.rates.length > 0) {
        rateOptions = state.rates;
        renderMenu();
      }
      if (Number.isFinite(state.rate) && state.rate > 0) {
        currentRate = state.rate;
        applyRate();
        updateButton();
        markActive();
      }
    })
    .catch(() => {
      // 主进程未注册 handler 时保持默认 1.0×
    });
}

function bootstrap() {
  if (window[INIT_FLAG]) return;
  window[INIT_FLAG] = true;
  init();
}

/**
 * 等 AngularJS bootstrap（$compile / transclude）完成后再插 DOM。
 * 最多等 5 秒，超时也强制挂载，由 pruneDuplicates 兜底清理副本。
 */
function waitForAngular(attempt = 0) {
  if (window[INIT_FLAG]) return;
  let injectorReady = false;
  try {
    injectorReady = !!window.angular?.element?.(document)?.injector?.();
  } catch (err) {
    injectorReady = false;
  }
  if (injectorReady || attempt >= 100) {
    // 再让出一个 tick，确保当次 digest / transclude 已结束
    setTimeout(bootstrap, 0);
    return;
  }
  setTimeout(() => waitForAngular(attempt + 1), 50);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", waitForAngular, { once: true });
} else {
  waitForAngular();
}
