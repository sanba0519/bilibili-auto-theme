// ==UserScript==
// @name         哔哩哔哩 自动深浅色
// @namespace    https://lornyx.top/bilibili-auto-theme
// @version      1.2.2
// @description  让哔哩哔哩网页版主题自动跟随系统深浅色，或按自定义时间段自动切换，无需手动点开关。
// @author       lornyx
// @match        *://*.bilibili.com/*
// @match        *://bilibili.com/*
// @exclude      *://api.bilibili.com/*
// @exclude      *://api.vc.bilibili.com/*
// @exclude      *://passport.bilibili.com/*
// @exclude      *://data.bilibili.com/*
// @exclude      *://cm.bilibili.com/*
// @exclude      *://member.bilibili.com/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_addValueChangeListener
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  /* ============================================================
   * 一、常量与配置
   * ============================================================ */

  // B 站主题机制（从线上源码确认）：
  //   1. 偏好存在 cookie `theme_style` = light | dark，domain=.bilibili.com
  //   2. 页面用 <link id="__css-map__"> 加载 bili-theme/{light|dark}.css 切换整套 CSS 变量
  //   3. 首页等页面用 <html class="bili_dark"> 切换（CSS 里 .bili_dark 覆盖变量）
  //   4. <style id="__css-map-filter__"> 是深色补丁，浅色时整体被注释掉
  //   5. 切换后派发 document 上的 `biliThemeChange` 事件，Vue 组件靠它同步
  var COOKIE_NAME = 'theme_style';
  var THEME_BASE = '//s1.hdslb.com/bfs/seed/jinkela/short/bili-theme/';
  var DARK_CLASS = 'bili_dark';
  var CSS_MAP_ID = '__css-map__';
  var CSS_FILTER_ID = '__css-map-filter__';

  var CFG_KEY = 'bili_auto_theme_config_v1';
  var OVERRIDE_KEY = 'bili_auto_theme_override_v1'; // sessionStorage，仅本标签页

  var MODES = ['system', 'schedule', 'off'];
  var MODE_LABEL = {
    system: '跟随系统',
    schedule: '按时间切换',
    off: '关闭（不干预）'
  };
  var DEFAULTS = { mode: 'system', darkStart: '18:00', darkEnd: '06:00', showButton: true };

  /* ============================================================
   * 二、存储适配（Tampermonkey / Violentmonkey / 纯 localStorage 兜底）
   * ============================================================ */

  var store = {
    get: function (key, fallback) {
      try {
        if (typeof GM_getValue === 'function') {
          var v = GM_getValue(key, undefined);
          if (v !== undefined && v !== null) return v;
        }
      } catch (e) {}
      try {
        var raw = window.localStorage.getItem(key);
        if (raw !== null) return JSON.parse(raw);
      } catch (e2) {}
      return fallback;
    },
    set: function (key, value) {
      try {
        if (typeof GM_setValue === 'function') {
          GM_setValue(key, value);
          return;
        }
      } catch (e) {}
      try {
        window.localStorage.setItem(key, JSON.stringify(value));
      } catch (e2) {}
    }
  };

  var configCache = null;

  function normalizeConfig(raw) {
    var c = {};
    if (raw && typeof raw === 'object') c = raw;
    // 旧配置里的 dark / light 模式已移除，会自动落回「跟随系统」
    var mode = MODES.indexOf(c.mode) >= 0 ? c.mode : DEFAULTS.mode;
    var ds = validTime(c.darkStart) ? c.darkStart : DEFAULTS.darkStart;
    var de = validTime(c.darkEnd) ? c.darkEnd : DEFAULTS.darkEnd;
    return {
      mode: mode,
      darkStart: ds,
      darkEnd: de,
      showButton: c.showButton === false ? false : true
    };
  }

  function getConfig() {
    if (!configCache) configCache = normalizeConfig(store.get(CFG_KEY, null));
    return configCache;
  }

  // 局部更新：未传的字段沿用当前值
  function setConfig(patch) {
    var cur = getConfig();
    var next = {};
    for (var k in cur) next[k] = cur[k];
    if (patch && typeof patch === 'object') {
      for (var k2 in patch) next[k2] = patch[k2];
    }
    configCache = normalizeConfig(next);
    store.set(CFG_KEY, configCache);
  }

  function getOverride() {
    try {
      var v = window.sessionStorage.getItem(OVERRIDE_KEY);
      return v === 'dark' || v === 'light' ? v : '';
    } catch (e) {
      return '';
    }
  }

  function setOverride(theme) {
    try {
      if (theme) window.sessionStorage.setItem(OVERRIDE_KEY, theme);
      else window.sessionStorage.removeItem(OVERRIDE_KEY);
    } catch (e) {}
  }

  /* ============================================================
   * 三、目标主题计算
   * ============================================================ */

  function validTime(s) {
    return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  }

  function toMinutes(hhmm) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return -1;
    var h = parseInt(m[1], 10);
    var mi = parseInt(m[2], 10);
    if (h > 23 || mi > 59) return -1;
    return h * 60 + mi;
  }

  // 深色时段 [start, end)，支持跨午夜（start > end）
  function isDarkBySchedule(date, start, end) {
    var s = toMinutes(start);
    var e = toMinutes(end);
    if (s < 0 || e < 0) return false;
    var cur = date.getHours() * 60 + date.getMinutes();
    if (s === e) return true; // 起止相同 = 全天深色
    return s < e ? (cur >= s && cur < e) : (cur >= s || cur < e);
  }

  // 距离下一个时间边界还有多少毫秒（用于准点切换）
  function msToNextBoundary(now, start, end) {
    var s = toMinutes(start);
    var e = toMinutes(end);
    if (s < 0 || e < 0 || s === e) return -1;
    var cur = now.getHours() * 60 + now.getMinutes();
    var targets = [s, e];
    var best = Infinity;
    for (var i = 0; i < targets.length; i++) {
      var diff = targets[i] - cur;
      if (diff <= 0) diff += 24 * 60;
      if (diff < best) best = diff;
    }
    var ms = best * 60000 - (now.getSeconds() * 1000 + now.getMilliseconds());
    return ms > 0 ? ms : 1000;
  }

  var mql = null;
  try {
    mql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  } catch (e) {
    mql = null;
  }

  function systemIsDark() {
    return !!(mql && mql.matches);
  }

  // 返回 'dark' | 'light' | null（null = 不干预）
  function resolveTarget() {
    var cfg = getConfig();
    if (cfg.mode === 'off') return null;

    var base;
    if (cfg.mode === 'schedule') {
      base = isDarkBySchedule(new Date(), cfg.darkStart, cfg.darkEnd);
    } else {
      base = systemIsDark();
    }

    var ov = getOverride();
    if (ov === 'dark' || ov === 'light') return ov;
    return base ? 'dark' : 'light';
  }

  /* ============================================================
   * 四、应用主题（对齐 B 站原生切换逻辑）
   * ============================================================ */

  var lastApplied = null; // 上一次脚本设定的目标
  var applying = false; // 防止自身改动触发纠正循环

  function readThemeCookie() {
    try {
      var m = /(?:^|;\s*)theme_style=([^;]*)/.exec(document.cookie || '');
      return m ? m[1] : '';
    } catch (e) {
      return '';
    }
  }

  function writeThemeCookie(theme) {
    try {
      // 与 B 站自身写法一致：domain=.bilibili.com，365 天
      document.cookie =
        COOKIE_NAME + '=' + theme + '; domain=.bilibili.com; path=/; max-age=31536000';
    } catch (e) {}
  }

  function parseLinkTheme(link) {
    var href = '';
    try {
      href = link.getAttribute('href') || '';
    } catch (e) {}
    var m = /(light|dark)(_all)?\.css/.exec(href);
    return m ? { theme: m[1], all: !!m[2] } : null;
  }

  // <style id="__css-map-filter__">：浅色时整体注释，深色时放开（复刻 B 站 h7 逻辑）
  function syncFilter(el, theme) {
    var txt = '';
    try {
      txt = el.textContent || '';
    } catch (e) {}
    var trimmed = txt.trim();
    if (theme === 'light') {
      if (trimmed.indexOf('/*') === 0) return;
      el.textContent = '/*' + txt + '*/';
    } else {
      if (trimmed.indexOf('/*') !== 0) return;
      el.textContent = trimmed.replace(/^[/*]+|[/*]+$/g, '');
    }
  }

  // 幂等：把 DOM 同步到指定主题
  function syncDom(theme) {
    var isDark = theme === 'dark';
    var de = document.documentElement;
    if (de && de.classList) {
      var has = de.classList.contains(DARK_CLASS);
      if (isDark && !has) de.classList.add(DARK_CLASS);
      else if (!isDark && has) de.classList.remove(DARK_CLASS);
    }

    var link = null;
    try {
      link = document.getElementById(CSS_MAP_ID);
    } catch (e) {}
    if (link) {
      var info = parseLinkTheme(link);
      var all = info ? info.all : false;
      var name = all ? theme + '_all' : theme;
      var want = THEME_BASE + name + '.css';
      var cur = '';
      try {
        cur = link.getAttribute('href') || '';
      } catch (e2) {}
      if (cur !== want && !new RegExp('/' + name + '\\.css(\\?|$)').test(cur)) {
        try {
          link.setAttribute('href', want);
        } catch (e3) {}
      }
    }

    var filter = null;
    try {
      filter = document.getElementById(CSS_FILTER_ID);
    } catch (e4) {}
    if (filter) syncFilter(filter, theme);
  }

  function dispatchThemeEvent(theme) {
    try {
      document.dispatchEvent(
        new CustomEvent('biliThemeChange', {
          detail: { theme: theme },
          bubbles: true,
          cancelable: true
        })
      );
    } catch (e) {}
  }

  // 主题 CSS 预加载，降低换 link 时的白屏闪烁
  var preloaded = {};
  function preloadThemeCss(theme) {
    if (preloaded[theme]) return;
    var head = document.head || document.documentElement;
    if (!head) return;
    preloaded[theme] = true;
    try {
      var l = document.createElement('link');
      l.rel = 'preload';
      l.as = 'style';
      l.href = THEME_BASE + theme + '.css';
      l.setAttribute('data-bili-auto-theme', '1');
      head.appendChild(l);
    } catch (e) {}
  }

  function apply(theme, opts) {
    if (theme !== 'dark' && theme !== 'light') return;
    opts = opts || {};
    var changed = theme !== lastApplied;
    lastApplied = theme;
    applying = true;
    try {
      if (opts.writeCookie !== false && readThemeCookie() !== theme) {
        writeThemeCookie(theme);
      }
      syncDom(theme);
      if (changed || opts.force) dispatchThemeEvent(theme);
    } finally {
      applying = false;
    }
  }

  // 重新计算并应用；目标没变时只做一次 DOM 校正
  function refresh(force) {
    var target = resolveTarget();
    if (!target) {
      lastApplied = null;
      paintButton();
      paintPanel();
      return;
    }
    if (force || target !== lastApplied) apply(target, { force: !!force });
    else syncDom(target);
    paintButton();
    paintPanel();
  }

  /* ============================================================
   * 五、监控与兜底
   * ============================================================ */

  var stableObserversReady = false;
  var bootObserver = null;
  var headObserver = null;
  var classObserver = null;

  function onExternalMutation() {
    if (applying) return;
    var target = lastApplied;
    if (!target) return;
    syncDom(target);
  }

  function setupStableObservers() {
    if (stableObserversReady) return;
    var de = document.documentElement;
    if (!de || !document.head) return;
    stableObserversReady = true;
    if (bootObserver) {
      try {
        bootObserver.disconnect();
      } catch (e) {}
      bootObserver = null;
    }
    try {
      classObserver = new MutationObserver(onExternalMutation);
      classObserver.observe(de, { attributes: true, attributeFilter: ['class'] });
    } catch (e2) {}
    try {
      headObserver = new MutationObserver(onExternalMutation);
      headObserver.observe(document.head, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['href']
      });
    } catch (e3) {}
  }

  // 启动阶段：HTML 还在解析，紧盯 #__css-map__ / <html> 出现，第一时间纠正（零闪烁）
  function startBootWatch() {
    var target = resolveTarget();
    if (!target) return;
    lastApplied = target;
    if (target === 'dark') preloadThemeCss('dark');

    try {
      syncDom(target);
    } catch (e) {}

    try {
      bootObserver = new MutationObserver(function () {
        try {
          syncDom(lastApplied);
        } catch (e) {}
        if (document.head && document.getElementById(CSS_MAP_ID)) setupStableObservers();
      });
      bootObserver.observe(document, { childList: true, subtree: true });
    } catch (e2) {}

    window.setTimeout(function () {
      setupStableObservers();
      if (bootObserver) {
        try {
          bootObserver.disconnect();
        } catch (e3) {}
        bootObserver = null;
      }
    }, 4000);
  }

  var boundaryTimer = null;
  function scheduleBoundary() {
    if (boundaryTimer) {
      window.clearTimeout(boundaryTimer);
      boundaryTimer = null;
    }
    var cfg = getConfig();
    if (cfg.mode !== 'schedule' || getOverride()) return;
    var ms = msToNextBoundary(new Date(), cfg.darkStart, cfg.darkEnd);
    if (ms < 0) return;
    boundaryTimer = window.setTimeout(function () {
      refresh(false);
      scheduleBoundary();
    }, ms);
  }

  function startWatchers() {
    // 定时巡检：兜底纠正 + 时间表/系统状态变化
    window.setInterval(function () {
      try {
        refresh(false);
        // SPA 可能把节点从 DOM 摘掉，补挂一次
        if (getConfig().showButton && (!btnHost || !btnHost.isConnected)) mountButton();
      } catch (e) {}
    }, 1500);

    // 系统深浅色实时响应
    if (mql) {
      var onSystemChange = function () {
        if (getConfig().mode === 'system') refresh(false);
      };
      try {
        if (mql.addEventListener) mql.addEventListener('change', onSystemChange);
        else if (mql.addListener) mql.addListener(onSystemChange);
      } catch (e) {}
    }

    // 页面切回前台时再确认一次（时间表可能跨过边界 / 系统主题可能已变）
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) {
        refresh(false);
        scheduleBoundary();
      }
    });
    window.addEventListener('pageshow', function () {
      refresh(false);
    });

    // B 站原生切换（用户手动点了开关）：自动模式下纠正回脚本目标
    document.addEventListener('biliThemeChange', function (ev) {
      if (applying) return;
      var target = resolveTarget();
      if (!target) return;
      var got = ev && ev.detail && ev.detail.theme;
      if (got && got !== target) {
        window.setTimeout(function () {
          apply(target, { force: true });
        }, 0);
      }
    });

    // 多标签页配置同步
    try {
      if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(CFG_KEY, function () {
          configCache = null;
          refresh(true);
          scheduleBoundary();
          rebuildMenu();
          if (getConfig().showButton) mountButton();
          else unmountButton();
        });
      }
    } catch (e) {}

    scheduleBoundary();
  }

  /* ============================================================
   * 六、设置面板（Shadow DOM，避免被 B 站样式影响）
   * ============================================================ */

  var panelHost = null;
  var panelShadow = null;

  function readActualTheme() {
    var de = document.documentElement;
    if (de && de.classList && de.classList.contains(DARK_CLASS)) return 'dark';
    try {
      var link = document.getElementById(CSS_MAP_ID);
      if (link) {
        var info = parseLinkTheme(link);
        if (info) return info.theme;
      }
    } catch (e) {}
    return 'light';
  }

  function themeCn(t) {
    return t === 'dark' ? '深色' : t === 'light' ? '浅色' : '—';
  }

  function buildStatusText() {
    var cfg = getConfig();
    var target = resolveTarget();
    var lines = [
      '系统主题：<b>' + themeCn(systemIsDark() ? 'dark' : 'light') + '</b>',
      '模式：<b>' + MODE_LABEL[cfg.mode] + '</b>' +
        (cfg.mode === 'schedule' ? '（深色 ' + cfg.darkStart + ' → ' + cfg.darkEnd + '）' : ''),
      '目标主题：<b>' + themeCn(target) + '</b>',
      '页面当前：<b>' + themeCn(readActualTheme()) + '</b>'
    ];
    if (getOverride()) lines.push('本标签页已临时反转：<b>' + themeCn(getOverride()) + '</b>');
    return lines.join('<br>');
  }

  // 面板配色：浅色/深色两套变量，跟随页面当前主题（不写死白底）
  var PANEL_CSS =
    ':host{all:initial}' +
    '.wrap{--bg:#fff;--fg:#18191c;--sub:#61666d;--hint:#8a9099;--line:#e3e5e7;--soft:#f6f7f8;' +
    '--on:#fff5f8;--accent:#fb7299;--btn:#e3e5e7;--btnfg:#18191c;--mask:rgba(0,0,0,.45);' +
    '--shadow:rgba(0,0,0,.3);color-scheme:light;' +
    'position:fixed;inset:0;z-index:2147483647;background:var(--mask);display:flex;' +
    'align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",' +
    '"PingFang SC","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.6;color:var(--fg)}' +
    '.wrap.dark{--bg:#242628;--fg:#E7E9EB;--sub:#A2A7AE;--hint:#9AA0A8;--line:#3D4043;' +
    '--soft:#1B1C1E;--on:#33262B;--accent:#FB7299;--btn:#3D4043;--btnfg:#E7E9EB;' +
    '--mask:rgba(0,0,0,.62);--shadow:rgba(0,0,0,.65);color-scheme:dark}' +
    '.box{width:380px;max-width:92vw;max-height:88vh;overflow:auto;background:var(--bg);border-radius:12px;' +
    'box-shadow:0 12px 40px var(--shadow);padding:20px 22px;box-sizing:border-box;' +
    'transition:background-color .2s,color .2s}' +
    'h3{margin:0 0 2px;font-size:16px;font-weight:600;color:var(--fg)}' +
    '.sub{color:var(--sub);font-size:12px;margin-bottom:14px}' +
    '.status{background:var(--soft);border-radius:8px;padding:10px 12px;margin-bottom:14px;' +
    'font-size:12px;color:var(--sub)}' +
    '.status b{color:var(--fg);font-weight:600}' +
    '.modes{display:flex;flex-direction:column;gap:6px;margin-bottom:12px}' +
    '.modes label{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--line);' +
    'border-radius:8px;cursor:pointer;color:var(--fg);transition:background-color .15s,border-color .15s}' +
    '.modes label:hover{border-color:var(--accent)}' +
    '.modes label.on{border-color:var(--accent);background:var(--on)}' +
    '.modes input{accent-color:var(--accent);margin:0}' +
    '.modes .hint{color:var(--hint);font-size:12px;margin-left:auto}' +
    '.times{display:flex;gap:8px;align-items:center;margin-bottom:16px;padding:10px 12px;background:var(--soft);' +
    'border-radius:8px;font-size:13px;color:var(--sub)}' +
    '.times.off{opacity:.45}' +
    '.times input[type=time]{border:1px solid var(--line);border-radius:6px;padding:4px 6px;font-size:13px;' +
    'background:var(--bg);color:var(--fg);color-scheme:inherit}' +
    '.times input[type=time]:disabled{opacity:.6;cursor:not-allowed}' +
    '.row{display:flex;align-items:center;gap:8px;margin-bottom:16px;font-size:13px;color:var(--sub);cursor:pointer}' +
    '.row input{accent-color:var(--accent);margin:0}' +
    '.btns{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}' +
    'button{border:none;border-radius:8px;padding:8px 14px;font-size:13px;cursor:pointer;background:var(--btn);' +
    'color:var(--btnfg);font-family:inherit;transition:background-color .15s,color .15s}' +
    'button.primary{background:var(--accent);color:#fff}' +
    'button.ghost{background:transparent;color:var(--sub)}' +
    'button:hover{opacity:.9}' +
    'button:focus-visible,.modes label:focus-within{outline:2px solid var(--accent);outline-offset:2px}';

  var PANEL_HTML =
    '<style>' + PANEL_CSS + '</style>' +
    '<div class="wrap">' +
    '<div class="box">' +
    '<h3>哔哩哔哩 自动深浅色</h3>' +
    '<div class="sub">跟随系统，或按自定义时间段自动切换网页主题（右下角按钮可拖拽 / 右键临时反转）</div>' +
    '<div class="status" id="st"></div>' +
    '<div class="modes" id="modes">' +
    '<label data-m="system"><input type="radio" name="m" value="system"><span>跟随系统</span>' +
    '<span class="hint">实时响应系统深浅色</span></label>' +
    '<label data-m="schedule"><input type="radio" name="m" value="schedule"><span>按时间切换</span>' +
    '<span class="hint">自定义深色时段</span></label>' +
    '<label data-m="off"><input type="radio" name="m" value="off"><span>关闭</span>' +
    '<span class="hint">脚本不再干预</span></label>' +
    '</div>' +
    '<div class="times" id="times">' +
    '<span>深色</span><input type="time" id="ds" step="60"><span>至</span>' +
    '<input type="time" id="de" step="60"><span>浅色</span>' +
    '</div>' +
    '<label class="row" id="btnrow"><input type="checkbox" id="showbtn">' +
    '<span>显示页面右下角悬浮按钮</span></label>' +
    '<div class="btns">' +
    '<button class="ghost" id="flip">本标签页临时反转</button>' +
    '<button id="cancel">取消</button>' +
    '<button class="primary" id="save">保存并应用</button>' +
    '</div>' +
    '</div>' +
    '</div>';

  function closePanel() {
    if (panelHost && panelHost.parentNode) panelHost.parentNode.removeChild(panelHost);
    panelHost = null;
    panelShadow = null;
  }

  // 面板配色跟随页面当前主题（深色页面用深色面板）
  function paintPanel() {
    if (!panelShadow) return;
    var wrap = panelShadow.querySelector('.wrap');
    if (wrap) wrap.classList.toggle('dark', readActualTheme() === 'dark');
  }

  function openPanel() {
    try {
      openPanelInner();
    } catch (e) {
      closePanel();
    }
  }

  function openPanelInner() {
    closePanel();
    var cfg = getConfig();
    var host = document.createElement('div');
    host.setAttribute('data-bili-auto-theme', 'panel');
    var shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    shadow.innerHTML = PANEL_HTML;
    panelShadow = shadow;
    paintPanel();

    var $ = function (id) {
      return shadow.querySelector('#' + id);
    };
    var stEl = $('st');
    var modesEl = $('modes');
    var timesEl = $('times');
    var dsEl = $('ds');
    var deEl = $('de');
    var showBtnEl = $('showbtn');
    if (!stEl || !modesEl || !timesEl || !dsEl || !deEl || !showBtnEl) {
      throw new Error('panel markup incomplete');
    }

    var paint = function (mode) {
      stEl.innerHTML = buildStatusText();
      var labels = modesEl.querySelectorAll('label') || [];
      for (var i = 0; i < labels.length; i++) {
        var m = labels[i].getAttribute('data-m');
        var on = m === mode;
        labels[i].classList.toggle('on', on);
        var radio = labels[i].querySelector('input');
        if (radio) radio.checked = on;
      }
      timesEl.classList.toggle('off', mode !== 'schedule');
      dsEl.disabled = deEl.disabled = mode !== 'schedule';
    };

    dsEl.value = cfg.darkStart;
    deEl.value = cfg.darkEnd;
    showBtnEl.checked = cfg.showButton !== false;
    paint(cfg.mode);

    modesEl.addEventListener('change', function (ev) {
      var t = ev.target;
      if (t && t.name === 'm') paint(t.value);
    });
    var wrapEl = shadow.querySelector('.wrap');
    if (wrapEl) {
      wrapEl.addEventListener('click', function (ev) {
        if (ev.target === this) closePanel();
      });
    }
    $('cancel').addEventListener('click', closePanel);
    $('flip').addEventListener('click', function () {
      flipCurrentTab();
      paint((shadow.querySelector('input[name=m]:checked') || {}).value || getConfig().mode);
    });
    $('save').addEventListener('click', function () {
      var checked = shadow.querySelector('input[name=m]:checked');
      var mode = checked ? checked.value : getConfig().mode;
      setConfig({
        mode: mode,
        darkStart: validTime(dsEl.value) ? dsEl.value : getConfig().darkStart,
        darkEnd: validTime(deEl.value) ? deEl.value : getConfig().darkEnd,
        showButton: !!showBtnEl.checked
      });
      setOverride('');
      refresh(true);
      scheduleBoundary();
      if (showBtnEl.checked) mountButton();
      else unmountButton();
      rebuildMenu();
      closePanel();
    });

    (document.body || document.documentElement).appendChild(host);
    panelHost = host;
  }

  /* ============================================================
   * 七、页面悬浮入口按钮
   * ============================================================ */

  var BTN_ID = 'bili-auto-theme-fab';
  var btnHost = null;
  var btnShadow = null;

  // 太阳 / 月亮 图标（内联 SVG，不依赖外部资源）
  var ICON_SUN =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="12" cy="12" r="4.2"></circle>' +
    '<path d="M12 2.5v2.4M12 19.1v2.4M4.2 4.2l1.7 1.7M18.1 18.1l1.7 1.7M2.5 12h2.4M19.1 12h2.4' +
    'M4.2 19.8l1.7-1.7M18.1 5.9l1.7-1.7"></path></svg>';
  var ICON_MOON =
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" stroke="none">' +
    '<path d="M20.5 14.6A8.6 8.6 0 1 1 9.4 3.5a7 7 0 0 0 11.1 11.1z"></path></svg>';

  var FAB_HTML =
    '<style>' +
    ':host{all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483640}' +
    '.fab{position:fixed;right:20px;bottom:20px;z-index:2147483640;width:40px;height:40px;' +
    'border-radius:50%;border:1px solid rgba(0,0,0,.08);background:#fff;color:#18191c;cursor:pointer;' +
    'display:flex;align-items:center;justify-content:center;opacity:.55;transition:opacity .15s,' +
    'box-shadow .15s;box-shadow:0 2px 10px rgba(0,0,0,.18);padding:0;touch-action:none;' +
    'user-select:none;-webkit-user-select:none;' +
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}' +
    '.fab:hover{opacity:1;box-shadow:0 4px 16px rgba(0,0,0,.28)}' +
    '.fab.dragging{opacity:1;cursor:grabbing;transition:none}' +
    '.fab.dark{background:#242628;color:#E7E9EB;border-color:rgba(255,255,255,.12)}' +
    '.fab.off{background:#f6f7f8;color:#8a9099}' +
    '.fab.dark.off{background:#2F3134;color:#7F858C;border-color:rgba(255,255,255,.1)}' +
    '.fab svg{display:block;pointer-events:none}' +
    '.tip{position:fixed;right:68px;bottom:26px;z-index:2147483640;background:rgba(24,25,28,.92);' +
    'color:#fff;font-size:12px;line-height:1.5;padding:6px 10px;border-radius:6px;white-space:nowrap;' +
    'pointer-events:none;opacity:0;transition:opacity .15s;' +
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}' +
    '.tip.show{opacity:1}' +
    '</style>' +
    '<button class="fab" id="fab" type="button" aria-label="哔哩哔哩自动深浅色设置"></button>' +
    '<div class="tip" id="tip"></div>';

  // 按钮位置记忆（可拖拽，避免挡住 B 站自带的右下角按钮）
  var POS_KEY = 'bili_auto_theme_fab_pos_v1';
  var fabPos = undefined;
  var drag = null;

  function getFabPos() {
    if (fabPos === undefined) {
      var p = store.get(POS_KEY, null);
      fabPos =
        p && typeof p.left === 'number' && typeof p.top === 'number' ? p : null;
    }
    return fabPos;
  }

  function clampPos(left, top) {
    var w = window.innerWidth || 1280;
    var h = window.innerHeight || 720;
    return {
      left: Math.max(4, Math.min(w - 44, Math.round(left))),
      top: Math.max(4, Math.min(h - 44, Math.round(top)))
    };
  }

  function applyFabPos(fab) {
    var p = getFabPos();
    if (!p) return;
    var c = clampPos(p.left, p.top);
    fab.style.left = c.left + 'px';
    fab.style.top = c.top + 'px';
    fab.style.right = 'auto';
    fab.style.bottom = 'auto';
  }

  var tipTimer = null;
  function showTip(text, ms) {
    if (!btnShadow) return;
    var tip = btnShadow.querySelector('#tip');
    if (!tip) return;
    tip.textContent = text;
    tip.classList.add('show');
    if (tipTimer) window.clearTimeout(tipTimer);
    tipTimer = window.setTimeout(function () {
      tip.classList.remove('show');
    }, ms || 1600);
  }

  // 让按钮外观反映当前状态：图标=当前页面主题，灰掉=脚本已关闭
  function paintButton() {
    if (!btnShadow) return;
    var fab = btnShadow.querySelector('#fab');
    if (!fab) return;
    var cfg = getConfig();
    var isDark = readActualTheme() === 'dark';
    var off = cfg.mode === 'off';
    fab.innerHTML = isDark ? ICON_MOON : ICON_SUN;
    fab.classList.toggle('dark', isDark);
    fab.classList.toggle('off', off);
    var title = off
      ? '自动深浅色：已关闭\n左键设置 · 右键临时反转 · 可拖拽移动'
      : '自动深浅色：' +
        MODE_LABEL[cfg.mode] +
        ' · 当前' +
        themeCn(isDark ? 'dark' : 'light') +
        '\n左键设置 · 右键临时反转 · 可拖拽移动';
    fab.setAttribute('title', title);
    fab.setAttribute('aria-label', title);
  }

  function unmountButton() {
    if (btnHost && btnHost.parentNode) btnHost.parentNode.removeChild(btnHost);
    btnHost = null;
    btnShadow = null;
    drag = null;
  }

  function flipCurrentTab() {
    var cur = readActualTheme();
    var next = cur === 'dark' ? 'light' : 'dark';
    setOverride(next);
    refresh(true);
    scheduleBoundary();
    paintButton();
    showTip('本标签页已临时切到' + themeCn(next));
  }

  function mountButton() {
    if (btnHost && btnHost.isConnected) {
      paintButton();
      return;
    }
    unmountButton();
    if (!getConfig().showButton) return;
    var parent = document.body || document.documentElement;
    if (!parent) return;

    var host = document.createElement('div');
    host.id = BTN_ID;
    host.setAttribute('data-bili-auto-theme', 'fab');
    btnShadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    btnShadow.innerHTML = FAB_HTML;

    var fab = btnShadow.querySelector('#fab');
    if (!fab) {
      btnShadow = null;
      return;
    }
    applyFabPos(fab);

    // 右键：临时反转当前标签页主题（不打开面板）
    fab.addEventListener('contextmenu', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      flipCurrentTab();
    });

    if (typeof window.PointerEvent === 'function') {
      // 左键：点一下开面板；按住拖动则移动位置并记住
      fab.addEventListener('pointerdown', function (ev) {
        if (ev.button !== 0) return;
        var rect = fab.getBoundingClientRect();
        drag = {
          id: ev.pointerId,
          sx: ev.clientX,
          sy: ev.clientY,
          ox: rect.left,
          oy: rect.top,
          moved: false
        };
        try {
          fab.setPointerCapture(ev.pointerId);
        } catch (e) {}
      });
      fab.addEventListener('pointermove', function (ev) {
        if (!drag || ev.pointerId !== drag.id) return;
        var dx = ev.clientX - drag.sx;
        var dy = ev.clientY - drag.sy;
        if (!drag.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
        if (!drag.moved) {
          drag.moved = true;
          fab.classList.add('dragging');
        }
        var c = clampPos(drag.ox + dx, drag.oy + dy);
        fab.style.left = c.left + 'px';
        fab.style.top = c.top + 'px';
        fab.style.right = 'auto';
        fab.style.bottom = 'auto';
      });
      var endDrag = function (ev) {
        if (!drag || ev.pointerId !== drag.id) return;
        var moved = drag.moved;
        drag = null;
        fab.classList.remove('dragging');
        try {
          fab.releasePointerCapture(ev.pointerId);
        } catch (e) {}
        if (moved) {
          var rect = fab.getBoundingClientRect();
          fabPos = clampPos(rect.left, rect.top);
          store.set(POS_KEY, fabPos);
          showTip('按钮位置已保存');
        } else {
          openPanel();
        }
      };
      fab.addEventListener('pointerup', endDrag);
      fab.addEventListener('pointercancel', function () {
        drag = null;
        fab.classList.remove('dragging');
      });
    } else {
      fab.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        openPanel();
      });
    }

    parent.appendChild(host);
    btnHost = host;
    paintButton();
  }

  // 窗口尺寸变化时把按钮拉回可视区
  window.addEventListener('resize', function () {
    if (!btnShadow) return;
    var fab = btnShadow.querySelector('#fab');
    var p = getFabPos();
    if (fab && p) {
      fabPos = clampPos(p.left, p.top);
      applyFabPos(fab);
    }
  });

  /* ============================================================
   * 八、油猴菜单
   * ============================================================ */

  var menuIds = [];

  function rebuildMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    if (typeof GM_unregisterMenuCommand === 'function') {
      for (var i = 0; i < menuIds.length; i++) {
        try {
          GM_unregisterMenuCommand(menuIds[i]);
        } catch (e) {}
      }
    }
    menuIds = [];
    var cfg = getConfig();
    var reg = function (label, fn) {
      try {
        menuIds.push(GM_registerMenuCommand(label, fn));
      } catch (e) {}
    };

    reg('打开设置面板', openPanel);
    reg(
      (cfg.showButton !== false ? '隐藏' : '显示') + '页面悬浮按钮',
      function () {
        setConfig({ showButton: cfg.showButton === false });
        if (getConfig().showButton) mountButton();
        else unmountButton();
        rebuildMenu();
      }
    );
  }

  /* ============================================================
   * 九、启动
   * ============================================================ */

  // 尽早写 cookie：已登录用户的后续导航由服务端直接按 cookie 输出正确主题，首屏无闪烁
  var bootTarget = resolveTarget();
  if (bootTarget) {
    try {
      if (readThemeCookie() !== bootTarget) writeThemeCookie(bootTarget);
    } catch (e) {}
  }

  startBootWatch();

  var onReady = function () {
    try {
      refresh(false);
    } catch (e) {}
    setupStableObservers();
    startWatchers();
    rebuildMenu();
    try {
      mountButton();
    } catch (e2) {}
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady, { once: true });
  } else {
    onReady();
  }

  // 快捷键 Alt+Shift+T 打开设置面板
  document.addEventListener('keydown', function (ev) {
    if (ev.altKey && ev.shiftKey && (ev.key === 'T' || ev.key === 't')) {
      ev.preventDefault();
      openPanel();
    }
  });
})();
