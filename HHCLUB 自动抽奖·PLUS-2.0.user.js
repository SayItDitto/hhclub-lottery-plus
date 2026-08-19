// ==UserScript==
// @name         HHCLUB 自动抽奖·PLUS
// @namespace    http://tampermonkey.net/
// @version      2.0
// @description  自动执行hhanclub抽奖，支持数据持久化和统计分析
// @author       Timi
// @match        https://hhanclub.net/lucky.php*
// @grant        none
// @icon         https://img.remit.ee/api/file/BQACAgUAAyEGAASHRsPbAAKEE2ie35c8Z7uFMM3o7kGs8JLlxdoAA-EZAAKUwPlULub89nlMf6Y2BA.ico
// @run-at       document-idle
// @license      MIT

// @downloadURL https://update.greasyfork.org/scripts/545932/hhanclub%E8%87%AA%E5%8A%A8%E6%8A%BD%E5%A5%96%E5%A2%9E%E5%BC%BA%E7%89%88.user.js
// @updateURL https://update.greasyfork.org/scripts/545932/hhanclub%E8%87%AA%E5%8A%A8%E6%8A%BD%E5%A5%96%E5%A2%9E%E5%BC%BA%E7%89%88.meta.js
// ==/UserScript==

(function () {
    'use strict';

    const LOTTERY_API = 'https://hhanclub.net/plugin/lucky-draw';
    const STORAGE_KEY = 'hhanclub_lottery_stats';
    const LAYOUT_KEY = 'hhanclub_lottery_layout';

    const MIN_INTERVAL = 3;          // 秒，低于此值会被服务端判重复点击
    const MAX_INTERVAL_MS = 30000;   // 自适应退避上限
    const MAX_CONSECUTIVE_ERRORS = 10;
    const REQUEST_TIMEOUT_MS = 15000;
    const RING_CIRCUMFERENCE = 2 * Math.PI * 26;

    // 站点每次抽奖必出奖品，没有"谢谢参与"这类空奖，所以不统计中奖率（恒为 100%）

    // 官方规则：已是 VIP 或以上等级时中到 VIP，改为奖励憨豆
    const VIP_BONUS_BEANS = 1000000;
    const VIP_KEY = 'hhanclub_lottery_hasvip';
    const VIP_EXP_KEY = 'hhanclub_lottery_vipexp';

    const DEFAULT_TOTAL = {
        totalLotteryCount: 0,
        totalCost: 0,
        totalBeansWon: 0,
        totalInvites: 0,
        totalRainbowDays: 0,
        totalVipDays: 0,
        totalMakeupCards: 0,
        totalUploadGB: 0,
        totalPrizeStats: {}
    };

    const emptyCurrent = () => ({
        lotteryCount: 0, cost: 0, beansWon: 0, invites: 0, rainbowDays: 0,
        vipDays: 0, makeupCards: 0, uploadGB: 0, prizeStats: {}
    });


    // ---------- 运行状态 ----------
    let singleCost = 2000;
    let running = false;
    let lotteryTimer = null;
    let consecutiveErrors = 0;
    let dynamicInterval = 7000;
    let roundStartCount = 0;
    let stopMode = 'count';   // count | balance
    let stopValue = 10;
    let viewMode = 'current';

    let liveBalance = null;   // 本地记账余额
    let lastDomBalance = null;
    // lucky.php 上没有账号 VIP 状态（只有规则说明），脚本也只跑在这一页，
    // 所以靠手动标记 + 自动转移：中到 VIP 之后账号就有 VIP 了
    let hasVip = false;
    let vipExpiry = '';   // YYYY-MM-DD，空 = 不自动失效

    let currentStats = emptyCurrent();
    let totalStats = { ...DEFAULT_TOTAL };

    const el = {};

    // ---------- 持久化 ----------
    function saveStatsData() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(totalStats));
        } catch (error) {
            console.error('保存数据失败:', error);
        }
    }

    function loadStatsData() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            // 合并默认值，避免旧版本缺字段导致 undefined + n = NaN
            if (raw) return { ...DEFAULT_TOTAL, ...JSON.parse(raw) };
        } catch (error) {
            console.error('加载数据失败:', error);
        }
        return { ...DEFAULT_TOTAL };
    }

    // 本地日期（不用 toISOString —— 那是 UTC，东八区会差一天）
    const localISO = (d = new Date()) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    function setHasVip(v) {
        hasVip = v;
        try { localStorage.setItem(VIP_KEY, v ? '1' : '0'); } catch (_) { /* 隐私模式 */ }
        if (!el.panel) return;
        el.panel.classList.toggle('has-vip', v);
        el['vip-on'].checked = v;
    }

    function setVipExpiry(iso) {
        vipExpiry = iso || '';
        try { localStorage.setItem(VIP_EXP_KEY, vipExpiry); } catch (_) { /* 隐私模式 */ }
        if (el['vip-date']) el['vip-date'].value = vipExpiry;
    }

    // 到期日当天仍算有效；过期就自动翻回无 VIP，否则会一直按 100 万记账
    function vipActive() {
        if (!hasVip) return false;
        if (vipExpiry && vipExpiry < localISO()) {
            setHasVip(false);
            addLog(`VIP 已于 ${vipExpiry} 到期，之后中到 VIP 按天数记账`, 'warning');
            return false;
        }
        return true;
    }

    function saveLayout() {
        try {
            const p = el.panel;
            const folded = p.classList.contains('folded');
            localStorage.setItem(LAYOUT_KEY, JSON.stringify({
                left: p.style.left, top: p.style.top,
                // 折叠态尺寸是胶囊内容撑出来的，要存的是 dataset 里记着的展开态尺寸。
                // 用 || '' 兜底 —— undefined 会被 JSON.stringify 整个键省略掉
                width: (folded ? p.dataset.w : p.style.width) || '',
                height: (folded ? p.dataset.h : p.style.height) || '',
                folded
            }));
        } catch (_) { /* 隐私模式下 localStorage 可能不可写 */ }
    }

    function restoreLayout() {
        try {
            const s = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
            if (!s) return;
            const p = el.panel;
            if (s.left) { p.style.left = s.left; p.style.right = 'auto'; }
            if (s.top) p.style.top = s.top;
            // 展开态尺寸先进 dataset，折叠与否再决定要不要真的套到 style 上
            p.dataset.w = s.width || '';
            p.dataset.h = s.height || '';
            if (s.folded) p.classList.add('folded');
            applyFoldStyles(!!s.folded);
            clampIntoView();
        } catch (_) { /* 忽略损坏的布局数据 */ }
    }

    // ---------- 样式 ----------
    const PANEL_CSS = `
#hlt-panel{
    --p-bg:#fff; --p-card:#f4f5f7; --p-fg:#16181d; --p-muted:#8a9099; --p-line:#e9ebef;
    --p-accent:#2f6feb; --p-accent-soft:rgba(47,111,235,.15); --p-accent-fg:#fff;
    --p-danger:#d64550; --p-danger-soft:rgba(214,69,80,.09); --p-warn:#b57614;
    --p-seg-on:#fff; --p-border:.5px solid #e2e5ea;
    --p-shadow:0 2px 6px rgba(20,25,40,.05),0 10px 32px rgba(20,25,40,.09);
    position:fixed; top:20px; right:20px; width:320px; min-width:288px; max-width:460px;
    /* 详细层全开时面板可达 ~760px；没有这条上限，overflow:auto 永远不触发，
       底部操作按钮会被挤出视口够不着 */
    max-height:calc(100vh - 40px);
    background:var(--p-bg); color:var(--p-fg);
    border:var(--p-border); border-radius:14px; box-shadow:var(--p-shadow);
    z-index:2147483000; resize:both; overflow:auto; color-scheme:light;
    font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
}
@media (prefers-color-scheme:dark){
    #hlt-panel{
        --p-bg:#1c1e22; --p-card:#26292f; --p-fg:#eceef1; --p-muted:#9aa1ab; --p-line:#33373e;
        --p-accent:#5b8dff; --p-accent-soft:rgba(91,141,255,.18); --p-accent-fg:#12141a;
        --p-danger:#ff7b85; --p-danger-soft:rgba(255,123,133,.14); --p-warn:#e0b050;
        --p-seg-on:#3a3f47; --p-border:.5px solid #383c44;
        --p-shadow:0 2px 6px rgba(0,0,0,.3),0 12px 36px rgba(0,0,0,.4);
        color-scheme:dark;   /* 让原生 date/checkbox 跟着变暗，否则日历图标是黑的 */
    }
}
#hlt-panel *{box-sizing:border-box}
/* 不要在这里设 background —— "#hlt-panel button" 特异性高于 "#hlt-run"，会盖掉按钮自己的底色 */
#hlt-panel button{font-family:inherit;cursor:pointer;border:none;color:inherit}
#hlt-panel input{font-family:inherit}

#hlt-head{display:flex;align-items:center;justify-content:space-between;
    padding:10px 14px;border-bottom:1px solid var(--p-line);cursor:move;user-select:none}
#hlt-head .t{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:600}
#hlt-dot{width:7px;height:7px;border-radius:50%;background:var(--p-muted);flex:none;transition:background .2s}
#hlt-panel.is-running #hlt-dot{background:var(--p-accent);animation:hlt-pulse 2s ease-in-out infinite}
#hlt-panel.has-error #hlt-dot{background:var(--p-danger);animation:none}
@keyframes hlt-pulse{0%,100%{box-shadow:0 0 0 0 var(--p-accent-soft)}50%{box-shadow:0 0 0 4px var(--p-accent-soft)}}
.hlt-ico{background:none;color:var(--p-muted);font-size:14px;line-height:1;padding:4px 7px;border-radius:6px}
.hlt-ico:hover{background:var(--p-card);color:var(--p-fg)}
.hlt-ico.is-on{background:var(--p-card);color:var(--p-fg)}
#hlt-body{padding:14px}

/* hero */
#hlt-hero{display:flex;align-items:center;justify-content:space-between;gap:12px}
.hlt-hl{font-size:11px;color:var(--p-muted);letter-spacing:.04em}
#hlt-balance{font-size:27px;font-weight:600;line-height:1.15;letter-spacing:-.02em;
    font-variant-numeric:tabular-nums;margin-top:2px}
#hlt-hero-sub{font-size:11px;color:var(--p-muted);margin-top:3px}
#hlt-max{color:var(--p-accent);font-weight:600;cursor:pointer;border-bottom:1px dashed var(--p-accent)}
#hlt-ring{width:58px;height:58px;flex:none}
#hlt-ring .bg{fill:none;stroke:var(--p-line);stroke-width:5}
#hlt-ring .fg{fill:none;stroke:var(--p-accent);stroke-width:5;stroke-linecap:round;
    transform:rotate(-90deg);transform-origin:32px 32px;transition:stroke-dashoffset .3s}
#hlt-ring .n{fill:var(--p-fg);font-size:16px;font-weight:600;text-anchor:middle}
#hlt-ring .d{fill:var(--p-muted);font-size:8px;text-anchor:middle}

#hlt-bar{height:3px;background:var(--p-line);border-radius:2px;overflow:hidden;margin:13px 0 5px}
#hlt-bar i{display:block;height:100%;width:0;background:var(--p-accent);border-radius:2px;transition:width .3s}
#hlt-barmeta{display:flex;justify-content:space-between;font-size:10px;color:var(--p-muted)}

/* controls */
#hlt-ctl{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:13px 0 10px}
#hlt-ctl label{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--p-muted);
    background:var(--p-card);border-radius:8px;padding:6px 9px}
#hlt-ctl label>span{flex:none;white-space:nowrap}
/* 模式选择器融进输入格，保留原生下拉箭头当作"可点"的提示 */
#hlt-ctl select{flex:none;max-width:62px;background:none;border:none;color:var(--p-muted);
    font-family:inherit;font-size:11px;padding:0;cursor:pointer}
#hlt-ctl select:focus{outline:none}
#hlt-ctl select:disabled{opacity:.6;cursor:not-allowed}
#hlt-ctl input{flex:1;width:100%;min-width:0;background:none;border:none;color:var(--p-fg);text-align:right;
    font-size:13px;font-weight:600;padding:0;font-variant-numeric:tabular-nums;-moz-appearance:textfield}
#hlt-ctl input::-webkit-outer-spin-button,#hlt-ctl input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
#hlt-ctl input:focus{outline:none}
#hlt-ctl em{font-style:normal;font-size:10px;flex:none}
#hlt-run{width:100%;padding:9px;border-radius:8px;font-size:13px;font-weight:600;
    background:var(--p-accent);color:var(--p-accent-fg);transition:background .15s}
#hlt-run.is-stop{background:var(--p-danger-soft);color:var(--p-danger)}
#hlt-run:disabled{background:var(--p-card);color:var(--p-muted);cursor:not-allowed}

/* stats */
#hlt-sec{border-top:1px solid var(--p-line);margin-top:14px;padding-top:12px}
#hlt-sechead{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
#hlt-seg{display:flex;background:var(--p-card);border-radius:8px;padding:2px}
#hlt-seg button{background:none;color:var(--p-muted);font-size:11px;padding:3px 11px;border-radius:7px}
#hlt-seg button.is-on{background:var(--p-seg-on);color:var(--p-fg);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.07)}
#hlt-detail-btn{background:none;color:var(--p-accent);font-size:11px;padding:0}
#hlt-metrics{display:grid;grid-template-columns:1fr 1fr;gap:7px}
.hlt-m{background:var(--p-card);border-radius:8px;padding:8px 10px;min-width:0}
.hlt-m .l{font-size:10px;color:var(--p-muted);letter-spacing:.03em}
.hlt-m .v{font-size:16px;font-weight:600;margin-top:1px;font-variant-numeric:tabular-nums;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hlt-m .v small{font-size:10px;font-weight:400;color:var(--p-muted);margin-left:1px}
.hlt-m .v.neg{color:var(--p-danger)}

/* 奖品统计：比指标卡轻一级 —— 无底色，纯两列文字，零值淡出 */
#hlt-prizes{display:grid;grid-template-columns:1fr 1fr;gap:0 12px;
    margin-top:11px;padding-top:10px;border-top:1px solid var(--p-line)}
.hlt-pv{display:flex;align-items:baseline;justify-content:space-between;gap:6px;
    font-size:11px;padding:3px 0;min-width:0}
.hlt-pv span{color:var(--p-muted);white-space:nowrap}
.hlt-pv b{font-weight:600;font-variant-numeric:tabular-nums;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hlt-pv.zero b{color:var(--p-muted);font-weight:400}

#hlt-vip-row{display:flex;align-items:center;justify-content:space-between;gap:8px;
    margin-top:9px;padding-top:9px;border-top:1px dashed var(--p-line);
    font-size:11px;color:var(--p-muted)}
#hlt-vip-row label{display:flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap}
#hlt-vip-row input[type=checkbox]{margin:0;cursor:pointer;accent-color:var(--p-accent)}
#hlt-vip-row input[type=date]{background:var(--p-card);border:none;border-radius:6px;color:var(--p-fg);
    font-family:inherit;font-size:11px;padding:2px 4px;min-width:0}
#hlt-vip-exp{display:none;align-items:center;gap:5px;min-width:0}
#hlt-panel.has-vip #hlt-vip-exp{display:inline-flex}
#hlt-panel.has-vip #hlt-vip-row{color:var(--p-accent)}

/* 站点奖品固定 11 种，不设 max-height —— 全部一次显示，不要内层滚动条。
   万一奖品变多，面板自身的 overflow:auto 兜底 */
#hlt-detail{display:none;margin-top:9px;padding-top:9px;border-top:1px dashed var(--p-line)}
#hlt-panel.show-detail #hlt-detail{display:block}
.hlt-pz{display:flex;align-items:center;gap:8px;margin-bottom:5px;font-size:10px}
.hlt-pz .n{width:84px;flex:none;color:var(--p-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hlt-pz .b{flex:1;min-width:0;height:6px;background:var(--p-line);border-radius:3px;overflow:hidden}
.hlt-pz .b i{display:block;height:100%;background:var(--p-accent);border-radius:3px;opacity:.75}
.hlt-pz .c{width:26px;flex:none;text-align:right;font-variant-numeric:tabular-nums}
.hlt-pz .p{width:44px;flex:none;text-align:right;font-variant-numeric:tabular-nums;color:var(--p-muted)}

#hlt-log{margin-top:12px;padding-top:10px;border-top:1px solid var(--p-line);display:none;
    max-height:132px;overflow-y:auto}
#hlt-panel.show-log #hlt-log{display:block}
.hlt-lg{font-size:10px;color:var(--p-muted);margin-bottom:3px;
    font-family:ui-monospace,SFMono-Regular,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hlt-lg.ok{color:var(--p-accent)}
.hlt-lg.warn{color:var(--p-warn)}
.hlt-lg.err{color:var(--p-danger)}

#hlt-foot{display:flex;align-items:center;gap:2px;margin-top:12px;padding-top:10px;border-top:1px solid var(--p-line)}
#hlt-foot .sp{flex:1}

/* 折叠态 */
#hlt-pill{display:none;align-items:center;gap:8px;padding:9px 14px;font-size:12px;
    font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;cursor:pointer;user-select:none}
#hlt-pill .sep{width:1px;height:11px;background:var(--p-line)}
#hlt-pill-profit{color:var(--p-danger)}
#hlt-pill-profit.pos{color:var(--p-accent)}
#hlt-panel.folded{width:auto;min-width:0;resize:none;border-radius:999px}
#hlt-panel.folded #hlt-head,#hlt-panel.folded #hlt-body{display:none}
#hlt-panel.folded #hlt-pill{display:flex}

/* 移动端（Edge/Android + Tampermonkey）
   touch-action:none —— 否则拖拽手势会被浏览器当成页面滚动，pointermove 直接断流 */
#hlt-head,#hlt-pill{touch-action:none}
@media (max-width:600px){
    /* 不写 left —— 拖动过一次后 right 会被置 auto，width 必须是具体值，否则面板塌成一条 */
    #hlt-panel{top:10px;right:10px;width:calc(100vw - 20px);min-width:0;max-width:none;
        max-height:calc(100vh - 20px);
        max-height:calc(100dvh - 20px);   /* 地址栏收起时 100vh 会溢出屏幕 */
        resize:none;font-size:14px}
    #hlt-panel.folded{width:auto}
    .hlt-ico{padding:8px 11px;font-size:16px}       /* 指尖点得中 */
    #hlt-seg button{padding:6px 14px}
    #hlt-run{padding:12px}
    #hlt-ctl input,#hlt-ctl select{font-size:16px}  /* <16px 会触发移动端输入自动放大 */
    #hlt-log{max-height:160px}
}
`;

    const PANEL_HTML = `
<div id="hlt-head">
    <span class="t"><i id="hlt-dot"></i>自动抽奖</span>
    <button id="hlt-fold" class="hlt-ico" title="折叠">−</button>
</div>
<div id="hlt-body">
    <div id="hlt-hero">
        <div>
            <div class="hlt-hl">憨豆余额</div>
            <div id="hlt-balance">—</div>
            <div id="hlt-hero-sub">单次 <span id="hlt-cost">2,000</span> · 还能抽 <span id="hlt-max" title="点击填入次数">—</span> 次</div>
        </div>
        <svg id="hlt-ring" viewBox="0 0 64 64" aria-hidden="true">
            <circle cx="32" cy="32" r="26" class="bg"></circle>
            <circle cx="32" cy="32" r="26" class="fg" stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(1)}" stroke-dashoffset="${RING_CIRCUMFERENCE.toFixed(1)}"></circle>
            <text x="32" y="34" class="n" id="hlt-ring-n">0</text>
            <text x="32" y="44" class="d" id="hlt-ring-d">/10</text>
        </svg>
    </div>
    <div id="hlt-bar"><i></i></div>
    <div id="hlt-barmeta"><span id="hlt-round">未开始</span><span id="hlt-eta">间隔 7s</span></div>

    <div id="hlt-ctl">
        <label><span>间隔</span><input type="number" inputmode="numeric" id="hlt-interval" value="7" min="${MIN_INTERVAL}" max="300"><em>秒</em></label>
        <label title="抽到什么条件为止">
            <select id="hlt-stop-mode">
                <option value="count">次数</option>
                <option value="balance">余额</option>
            </select>
            <input type="number" inputmode="numeric" id="hlt-stop-value" value="10"><em id="hlt-stop-unit">次</em>
        </label>
    </div>
    <button id="hlt-run">开始抽奖</button>

    <div id="hlt-sec">
        <div id="hlt-sechead">
            <div id="hlt-seg">
                <button data-mode="current" class="is-on">本次</button>
                <button data-mode="total">总计</button>
            </div>
            <button id="hlt-detail-btn">详细 ›</button>
        </div>
        <div id="hlt-metrics">
            <div class="hlt-m"><div class="l">已抽</div><div class="v" id="hlt-m-count">—</div></div>
            <div class="hlt-m"><div class="l">消耗憨豆</div><div class="v" id="hlt-m-cost">—</div></div>
            <div class="hlt-m"><div class="l">盈亏</div><div class="v" id="hlt-m-profit">—</div></div>
            <div class="hlt-m"><div class="l">盈亏率</div><div class="v" id="hlt-m-rate">—</div></div>
        </div>
        <div id="hlt-prizes">
            <div class="hlt-pv"><span>获得憨豆</span><b data-f="beansWon">0</b></div>
            <div class="hlt-pv"><span>邀请</span><b data-f="invites">0</b></div>
            <div class="hlt-pv"><span>彩虹ID</span><b data-f="rainbowDays" data-u="天">0</b></div>
            <div class="hlt-pv"><span>VIP</span><b data-f="vipDays" data-u="天">0</b></div>
            <div class="hlt-pv"><span>补签卡</span><b data-f="makeupCards" data-u="个">0</b></div>
            <div class="hlt-pv"><span>上传量</span><b data-f="uploadGB" data-u="GB">0</b></div>
        </div>
        <div id="hlt-vip-row">
            <label title="勾选后，中到 VIP 按官方规则折算 1,000,000 憨豆计入盈亏">
                <input type="checkbox" id="hlt-vip-on">账号已有 VIP
            </label>
            <span id="hlt-vip-exp">到期<input type="date" id="hlt-vip-date" title="留空表示不自动失效；过期后会自动取消 VIP 标记"></span>
        </div>
        <div id="hlt-detail"></div>
    </div>

    <div id="hlt-log"></div>

    <div id="hlt-foot">
        <button id="hlt-reset" class="hlt-ico" title="重置本次数据">↺</button>
        <button id="hlt-export" class="hlt-ico" title="导出统计 JSON">↓</button>
        <button id="hlt-import" class="hlt-ico" title="导入统计 JSON（与现有数据合并）">↑</button>
        <input type="file" id="hlt-file" accept="application/json,.json" hidden>
        <button id="hlt-clear" class="hlt-ico" title="清空历史数据">🗑</button>
        <span class="sp"></span>
        <button id="hlt-log-btn" class="hlt-ico" title="日志">☰</button>
    </div>
</div>
<div id="hlt-pill" title="点击展开">
    <i id="hlt-dot-pill" style="width:7px;height:7px;border-radius:50%;background:var(--p-muted);flex:none"></i>
    <span id="hlt-pill-progress">已停止</span>
    <span class="sep"></span>
    <span id="hlt-pill-profit">—</span>
</div>`;

    function buildPanel() {
        const style = document.createElement('style');
        style.textContent = PANEL_CSS;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'hlt-panel';
        panel.innerHTML = PANEL_HTML;
        document.body.appendChild(panel);

        el.panel = panel;
        for (const id of ['head', 'dot', 'dot-pill', 'fold', 'balance', 'cost', 'max', 'ring-n', 'ring-d',
            'bar', 'round', 'eta', 'interval', 'stop-mode', 'stop-value', 'stop-unit', 'run', 'seg', 'detail-btn', 'detail',
            'm-count', 'm-cost', 'm-profit', 'm-rate', 'prizes', 'vip-on', 'vip-date', 'log', 'log-btn', 'reset', 'export', 'clear',
            'pill', 'pill-progress', 'pill-profit', 'import', 'file']) {
            el[id] = panel.querySelector('#hlt-' + id);
        }
        el.ringFg = panel.querySelector('#hlt-ring .fg');
        el.barFill = panel.querySelector('#hlt-bar i');
    }

    // ---------- 数值 ----------
    const parseNum = (text) => {
        const n = parseFloat(String(text).replace(/[^\d.]/g, '')); // 去掉千分位逗号
        return isNaN(n) ? null : n;
    };

    const fmt = (n) => Math.round(n).toLocaleString('en-US');

    // 上传量是小数，别把 5.5GB 四舍五入成 6GB
    const fmtQty = (n) => Number.isInteger(n) ? fmt(n) : (+n.toFixed(1)).toLocaleString('en-US');

    const fmtSigned = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(n));

    const fmtCompact = (n) => {
        const s = n > 0 ? '+' : n < 0 ? '−' : '';
        const a = Math.abs(n);
        return s + (a >= 1000 ? (a / 1000).toFixed(1) + 'K' : fmt(a));
    };

    function fmtDuration(seconds) {
        if (seconds < 60) return `约 ${Math.round(seconds)} 秒`;
        if (seconds < 3600) return `约 ${Math.round(seconds / 60)} 分钟`;
        return `约 ${(seconds / 3600).toFixed(1)} 小时`;
    }

    // ---------- 余额 / 消耗 ----------
    function getSingleCost() {
        const node = document.querySelector('.use-bean');
        const n = node && parseNum(node.textContent);
        if (n) {
            singleCost = n;
            el.cost.textContent = fmt(singleCost);
        }
        return singleCost;
    }

    // ponytail: 抽奖走 AJAX，页面不会更新 .bean-number，所以本地记账。
    // DOM 值一旦自己变了（刷新/站点更新）就以 DOM 为准重新对齐。
    function syncBalance() {
        const node = document.querySelector('.bean-number');
        const dom = node ? parseNum(node.textContent) : null;
        if (dom !== null && dom !== lastDomBalance) {
            lastDomBalance = dom;
            liveBalance = dom;
        }
        if (liveBalance === null && dom === null) {
            addLog('无法获取憨豆余额 (.bean-number 未找到)', 'error');
            return 0;
        }
        return liveBalance ?? 0;
    }

    function updateBalanceDisplay() {
        const balance = syncBalance();
        const cost = getSingleCost();
        const maxPossible = cost > 0 ? Math.floor(balance / cost) : 0;

        el.balance.textContent = fmt(balance);
        el.max.textContent = fmt(maxPossible);

        if (!running) {
            const broke = balance < cost;
            el.run.disabled = broke;
            el.run.textContent = broke ? '余额不足' : '开始抽奖';
        }
        return maxPossible;
    }

    // ---------- 日志 ----------
    function addLog(message, type = 'info') {
        if (!el.log) { console.log(message); return; }
        const entry = document.createElement('div');
        entry.className = 'hlt-lg' + ({ error: ' err', success: ' ok', warning: ' warn' }[type] || '');
        entry.textContent = `${new Date().toLocaleTimeString('zh-CN', { hour12: false })}　${message}`;
        el.log.appendChild(entry);
        el.log.scrollTop = el.log.scrollHeight;
        while (el.log.children.length > 40) el.log.removeChild(el.log.firstChild);

        // 出错才值得打断视线：自动展开日志并把状态点变红
        if (type === 'error') {
            el.panel.classList.add('show-log', 'has-error');
            el['log-btn'].classList.add('is-on');
        }
    }

    // ---------- 奖品解析 ----------
    function parsePrizeText(prizeText) {
        const rules = [
            [/魔力|憨豆/, 'beans', '憨豆', '', /(\d+)/],
            [/邀请/, 'invite', '邀请', '', /(\d+)/],
            [/彩虹/, 'rainbow', '彩虹ID', '天', /(\d+)/],
            [/VIP/i, 'vip', 'VIP', '天', /(\d+)/],
            [/补签卡/, 'makeup', '补签卡', '个', /(\d+)/],
            [/上传量/, 'upload', '上传量', 'GB', /(\d+(?:\.\d+)?)\s*GB/i]
        ];
        for (const [test, type, name, unit, num] of rules) {
            if (!test.test(prizeText)) continue;
            const m = prizeText.match(num);
            if (m) return { type, name, unit, value: parseFloat(m[1]) };
        }
        return { type: 'unknown', name: prizeText, value: 0, unit: '' };
    }

    // ---------- 统计 ----------
    // vip 不走这里 —— 官方对它有特殊规则（已是 VIP 则折算憨豆），见 creditPrize()
    const FIELD_MAP = {
        beans: ['beansWon', 'totalBeansWon'],
        invite: ['invites', 'totalInvites'],
        rainbow: ['rainbowDays', 'totalRainbowDays'],   // 官方规则：多次时间累计
        makeup: ['makeupCards', 'totalMakeupCards'],
        upload: ['uploadGB', 'totalUploadGB']
    };

    function addBeans(n) {
        currentStats.beansWon += n;
        totalStats.totalBeansWon += n;
        if (liveBalance !== null) liveBalance += n;
    }

    function creditPrize(prize) {
        if (prize.type === 'vip') {
            if (vipActive()) {
                // 已是 VIP 或以上等级 → 折算 100 万憨豆，进盈亏
                addBeans(VIP_BONUS_BEANS);
                addLog(`已有 VIP，本次按官方规则折算 ${fmt(VIP_BONUS_BEANS)} 憨豆`, 'success');
            } else {
                currentStats.vipDays += prize.value;
                totalStats.totalVipDays += prize.value;
                // 从此账号就有 VIP 了，到期日按奖品天数往后推
                const exp = new Date();
                exp.setDate(exp.getDate() + prize.value);
                setHasVip(true);
                setVipExpiry(localISO(exp));
                addLog(`获得 VIP ${prize.value} 天（至 ${vipExpiry}），后续再中 VIP 将折算憨豆`, 'success');
            }
            return;
        }
        const fields = FIELD_MAP[prize.type];
        if (!fields) return;
        if (prize.type === 'beans') return addBeans(prize.value);
        currentStats[fields[0]] += prize.value;
        totalStats[fields[1]] += prize.value;
    }

    function recordDraw(prizeText) {
        // 消耗只在真正抽中一次时记账
        currentStats.cost += singleCost;
        currentStats.lotteryCount++;
        totalStats.totalCost += singleCost;
        totalStats.totalLotteryCount++;
        if (liveBalance !== null) liveBalance -= singleCost;

        creditPrize(parsePrizeText(prizeText));

        currentStats.prizeStats[prizeText] = (currentStats.prizeStats[prizeText] || 0) + 1;
        totalStats.totalPrizeStats[prizeText] = (totalStats.totalPrizeStats[prizeText] || 0) + 1;

        saveStatsData();
        updateDisplay();
        updateBalanceDisplay();
        updateProgress();
    }

    const viewData = () => viewMode === 'total' ? {
        lotteryCount: totalStats.totalLotteryCount, cost: totalStats.totalCost,
        beansWon: totalStats.totalBeansWon, invites: totalStats.totalInvites,
        rainbowDays: totalStats.totalRainbowDays, vipDays: totalStats.totalVipDays,
        makeupCards: totalStats.totalMakeupCards, uploadGB: totalStats.totalUploadGB,
        prizeStats: totalStats.totalPrizeStats
    } : currentStats;

    function updateDisplay() {
        const d = viewData();
        setMetric(el['m-count'], d.lotteryCount ? String(d.lotteryCount) : null, '次', false);
        setMetric(el['m-cost'], d.lotteryCount ? fmt(d.cost) : null, '', false);

        // 奖品统计：字段名和单位都写在 HTML 的 data-* 上，这里只填值
        for (const b of el.prizes.querySelectorAll('b')) {
            const v = d[b.dataset.f] || 0;
            b.textContent = fmtQty(v) + (b.dataset.u || '');
            b.parentElement.classList.toggle('zero', !v);
        }

        const profit = d.beansWon - d.cost;
        el['m-profit'].textContent = d.lotteryCount > 0 ? fmtSigned(profit) : '—';
        el['m-profit'].classList.toggle('neg', d.lotteryCount > 0 && profit < 0);

        setMetric(el['m-rate'], d.cost > 0 ? (profit / d.cost * 100).toFixed(1) : null, '%', d.cost > 0 && profit < 0);

        updatePrizeList(d);
        updatePill();
    }

    function setMetric(node, value, unit, negative) {
        node.innerHTML = '';
        if (value === null) { node.textContent = '—'; node.classList.remove('neg'); return; }
        // toFixed 产生 ASCII '-'，与 fmtSigned 的 U+2212 混用会让两张卡的数字对不齐
        node.append(String(value).replace('-', '−'), Object.assign(document.createElement('small'), { textContent: unit }));
        node.classList.toggle('neg', !!negative);
    }

    function updatePrizeList(d) {
        const list = el.detail;
        list.textContent = '';

        // 按简名聚合：同一奖品的不同文案（"魔力 1000" / "恭喜获得 1000 憨豆"）要并成一行，
        // 否则简名化之后会出现两行一模一样的标签
        const grouped = new Map();
        for (const [raw, count] of Object.entries(d.prizeStats)) {
            const p = parsePrizeText(raw);
            const label = p.type === 'unknown' ? raw : `${p.name} ${p.value}${p.unit}`;
            const g = grouped.get(label) || { count: 0, raw: [] };
            g.count += count;
            g.raw.push(raw);
            grouped.set(label, g);
        }
        const entries = [...grouped].sort((a, b) => b[1].count - a[1].count);
        if (!entries.length) {
            const empty = document.createElement('div');
            empty.style.cssText = 'text-align:center;color:var(--p-muted);font-size:11px;padding:8px';
            empty.textContent = '暂无奖品数据';
            list.appendChild(empty);
            return;
        }
        // 条长 = 该奖品次数 / 已抽总次数，读出来就是真实占比
        const total = Math.max(1, d.lotteryCount);
        for (const [label, { count, raw }] of entries) {
            const row = document.createElement('div');
            row.className = 'hlt-pz';
            const name = document.createElement('span');
            name.className = 'n';
            // 简名（"憨豆 500"）比原始文案（"恭喜获得 500 憨豆"）短，窄列里放得下
            name.textContent = label;
            name.title = raw.join(' / ');   // textContent + title —— 奖品文案来自服务端
            const ratio = (count / total * 100).toFixed(2);
            const c = document.createElement('span');
            c.className = 'c';
            c.textContent = count;
            const bar = document.createElement('span');
            bar.className = 'b';
            const fill = document.createElement('i');
            fill.style.width = ratio + '%';
            bar.appendChild(fill);
            const pct = document.createElement('span');
            pct.className = 'p';
            pct.textContent = ratio + '%';   // 与条长同源，读数和条形永远一致
            row.append(name, c, bar, pct);
            list.appendChild(row);
        }
    }

    // 无限模式下没有可信的总数，环只当计数器用，进度弧留空
    const ruleText = () => `余额 < ${fmt(stopValue)} 停`;

    function updateProgress() {
        const done = Math.max(0, currentStats.lotteryCount - roundStartCount);
        const limited = stopMode === 'count';
        const ratio = limited ? Math.min(1, done / stopValue) : 0;

        el.barFill.style.width = ratio * 100 + '%';
        el.ringFg.setAttribute('stroke-dashoffset', (RING_CIRCUMFERENCE * (1 - ratio)).toFixed(1));
        el['ring-n'].textContent = done;
        el['ring-d'].textContent = limited ? '/' + stopValue : '∞';

        el.round.textContent = !running ? (done ? `已完成 ${done} 次` : '未开始')
            : limited ? `本轮 ${done} / ${stopValue}` : `已抽 ${done} 次`;
        el.eta.textContent = !running ? `间隔 ${readInterval() / 1000}s`
            : limited ? `间隔 ${dynamicInterval / 1000}s · ${fmtDuration((stopValue - done) * dynamicInterval / 1000)}`
                : `间隔 ${dynamicInterval / 1000}s · ${ruleText()}`;
        updatePill();
    }

    function updatePill() {
        const done = Math.max(0, currentStats.lotteryCount - roundStartCount);
        el['pill-progress'].textContent = !running ? '已停止'
            : stopMode === 'count' ? `${done}/${stopValue}` : `${done} 次`;
        el['dot-pill'].style.background = running ? 'var(--p-accent)' : 'var(--p-muted)';
        const profit = currentStats.beansWon - currentStats.cost;
        el['pill-profit'].textContent = currentStats.lotteryCount ? fmtCompact(profit) : '—';
        el['pill-profit'].classList.toggle('pos', profit > 0);
    }

    // ---------- 抽奖 ----------
    async function performLottery() {
        try {
            // 只保留浏览器真正允许设置的 header（origin/referer/user-agent/sec-* 均为禁止修改项，写了也会被丢弃）
            const response = await fetch(LOTTERY_API, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'accept': '*/*', 'x-requested-with': 'XMLHttpRequest' },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            });
            const text = await response.text();
            let parsed = null;
            try { parsed = JSON.parse(text); } catch (_) { /* 非 JSON 响应保持原文 */ }
            return { success: response.ok, status: response.status, data: text, parsed };
        } catch (error) {
            return { success: false, error: error.message };
        }
    }

    // 返回停止原因，null 表示继续。纯函数，__hltSelfTest() 会直接测它
    function shouldStop(mode, value, ctx) {
        // 硬约束：余额不够抽一次，任何模式都得停，否则只会去发必然失败的请求
        if (ctx.balance < ctx.singleCost) {
            return `余额 ${fmt(ctx.balance)} 不足单次消耗 ${fmt(ctx.singleCost)}`;
        }
        if (mode === 'count') {
            return ctx.done >= value ? `本轮达到 ${fmt(value)} 次` : null;
        }
        // 余额模式：阈值可设得比单次消耗更高，用来给账户留底
        return ctx.balance < value ? `余额 ${fmt(ctx.balance)} 已不足 ${fmt(value)}` : null;
    }

    const stopCheckContext = () => ({
        done: Math.max(0, currentStats.lotteryCount - roundStartCount),
        balance: liveBalance ?? 0,
        singleCost
    });

    function bumpErrors(reason) {
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            addLog(`连续失败 ${consecutiveErrors} 次（${reason}），已自动停止`, 'error');
            stopLottery();
            return true;
        }
        return false;
    }

    async function performSingleLottery() {
        const reason = shouldStop(stopMode, stopValue, stopCheckContext());
        if (reason) {
            addLog(`${reason}，自动停止`, 'info');
            stopLottery();
            return;
        }

        const done = currentStats.lotteryCount - roundStartCount;
        addLog(`第 ${currentStats.lotteryCount + 1} 次抽奖（本轮第 ${done + 1} 次）`, 'info');
        const result = await performLottery();
        if (!running) return; // 请求期间被手动停止

        if (!result.success) {
            bumpErrors(result.error || result.status);
            addLog(`请求失败: ${result.error || result.status}（${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}）`, 'error');
            return;
        }

        const data = result.parsed;
        if (!data) {
            consecutiveErrors = 0;
            addLog(`非 JSON 响应: ${result.data.slice(0, 80)}`, 'warning');
            return;
        }

        if (data.ret === 0) {
            consecutiveErrors = 0;
            el.panel.classList.remove('has-error');
            dynamicInterval = readInterval();
            const prizeText = data.data?.prize_text || '未知奖品';
            addLog(`抽中 ${prizeText}`, 'success');
            recordDraw(prizeText);
            return;
        }

        const msg = data.msg || '未知错误';
        if (/重复点击|请稍后|频繁/.test(msg)) {
            // 未实际扣豆，不计消耗；退避后重试
            if (bumpErrors(msg)) return;
            if (consecutiveErrors >= 3) {
                dynamicInterval = Math.min(dynamicInterval * 1.5, MAX_INTERVAL_MS);
                addLog(`${msg}，间隔已调至 ${Math.round(dynamicInterval / 1000)} 秒`, 'warning');
                updateProgress();
            } else {
                addLog(`${msg}，稍后重试（${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}）`, 'warning');
            }
        } else if (/次数|用完|余额不足|不足/.test(msg)) {
            addLog(`${msg}，已停止抽奖`, 'error');
            stopLottery();
        } else {
            if (bumpErrors(msg)) return;
            addLog(`${msg}（ret=${data.ret}）（${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}）`, 'error');
        }
    }

    async function loop() {
        // ponytail: 递归 setTimeout 而非 setInterval —— 保证同一时刻只有一个请求在飞
        while (running) {
            await performSingleLottery();
            if (!running) break;
            await new Promise(r => { lotteryTimer = setTimeout(r, dynamicInterval); });
        }
    }

    const readInterval = () =>
        Math.max(MIN_INTERVAL, parseInt(el.interval.value, 10) || 7) * 1000;

    const STOP_UNITS = { count: '次', balance: '豆' };
    const STOP_DEFAULTS = {
        count: () => 10,
        balance: () => singleCost    // 抽到抽不动为止
    };

    // 次数 ≥1；余额下限不能低于单次消耗（回写让用户看见生效值）
    function readStopValue() {
        stopMode = el['stop-mode'].value;
        const raw = parseInt(el['stop-value'].value, 10);
        stopValue = Number.isNaN(raw) ? STOP_DEFAULTS[stopMode]()
            : stopMode === 'count' ? Math.max(1, raw)
                : Math.max(singleCost, raw);
        el['stop-value'].value = stopValue;
        return stopValue;
    }

    function applyStopMode() {
        readStopValue();
        el['stop-unit'].textContent = STOP_UNITS[stopMode];
        if (!running) updateProgress();
    }

    function startLottery() {
        if (running) return;
        readStopValue();
        dynamicInterval = readInterval();
        el.interval.value = dynamicInterval / 1000;   // 回写被 clamp 的值
        consecutiveErrors = 0;
        roundStartCount = currentStats.lotteryCount;
        running = true;

        el.panel.classList.add('is-running');
        el.panel.classList.remove('has-error');
        el.run.textContent = '停止抽奖';
        el.run.classList.add('is-stop');
        el.interval.disabled = el['stop-value'].disabled = el['stop-mode'].disabled = true;
        updateProgress();

        addLog(`开始抽奖，间隔 ${dynamicInterval / 1000} 秒，${stopMode === 'count' ? `本轮 ${stopValue} 次` : ruleText()}`, 'info');
        loop();
    }

    function stopLottery() {
        running = false;
        clearTimeout(lotteryTimer);
        lotteryTimer = null;

        el.panel.classList.remove('is-running');
        el.run.classList.remove('is-stop');
        el.interval.disabled = el['stop-value'].disabled = el['stop-mode'].disabled = false;
        updateBalanceDisplay();   // 内部会把按钮恢复成"开始抽奖"或"余额不足"
        updateProgress();
        addLog('抽奖已停止', 'info');
    }

    function resetCurrentData() {
        if (running) return addLog('请先停止抽奖再重置数据', 'warning');
        if (!confirm('确定要重置本次会话的数据吗？')) return;
        currentStats = emptyCurrent();
        roundStartCount = 0;
        updateDisplay();
        updateProgress();
        addLog('本次会话数据已重置', 'success');
    }

    function clearTotalData() {
        if (!confirm('确定要清空所有历史数据吗？此操作无法撤销！')) return;
        localStorage.removeItem(STORAGE_KEY);
        totalStats = loadStatsData();
        updateDisplay();
        addLog('历史数据已清空', 'success');
    }

    function exportData() {
        const blob = new Blob([JSON.stringify({
            exportedAt: new Date().toISOString(), current: currentStats, total: totalStats
        }, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `hhanclub-lottery-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
        addLog('统计数据已导出', 'success');
    }

    // 兼容两种文件：完整导出 {current,total} 与只有 total 那一层的
    function pickTotal(json) {
        const t = json && (json.total || json);
        if (!t || typeof t.totalLotteryCount !== 'number') return null;
        return { ...DEFAULT_TOTAL, ...t };   // 补齐旧版本缺的字段，否则 undefined + n = NaN
    }

    // ponytail: 逐字段相加。抽奖记录没有 id，去重做不了 —— 同一份文件导入两次就是翻倍，
    // 所以确认框里把"合并后共 N 次"摆出来，让用户自己看得出重复
    function mergeTotals(a, b) {
        const out = { ...a };
        for (const k of Object.keys(DEFAULT_TOTAL)) {
            if (k !== 'totalPrizeStats') out[k] = (a[k] || 0) + (b[k] || 0);
        }
        out.totalPrizeStats = { ...a.totalPrizeStats };
        for (const [name, n] of Object.entries(b.totalPrizeStats || {})) {
            out.totalPrizeStats[name] = (out.totalPrizeStats[name] || 0) + n;
        }
        return out;
    }

    function importData(file) {
        const reader = new FileReader();
        reader.onerror = () => addLog('读取文件失败', 'error');
        reader.onload = () => {
            let data;
            try { data = pickTotal(JSON.parse(reader.result)); }
            catch (e) { return addLog(`导入失败: ${e.message}`, 'error'); }
            if (!data) return addLog('导入失败: 不是本脚本导出的统计文件', 'error');

            const merged = mergeTotals(totalStats, data);
            // 覆盖语义不另做按钮 —— 先点 🗑 清空历史再导入，就是覆盖
            const ok = confirm(
                `文件内含 ${fmt(data.totalLotteryCount)} 次抽奖记录。
` +
                `与现有 ${fmt(totalStats.totalLotteryCount)} 次合并后共 ${fmt(merged.totalLotteryCount)} 次。

` +
                `（想替换而不是合并：先点 🗑 清空历史，再导入）`);
            if (!ok) return;
            totalStats = merged;
            saveStatsData();
            updateDisplay();
            addLog(`已合并导入 ${fmt(data.totalLotteryCount)} 次记录，历史共 ${fmt(merged.totalLotteryCount)} 次`, 'success');
        };
        reader.readAsText(file);
    }

    // ---------- 拖拽 ----------
    const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

    function clampIntoView() {
        const p = el.panel;
        const r = p.getBoundingClientRect();
        if (p.style.left) p.style.left = clamp(r.left, 0, Math.max(0, innerWidth - r.width)) + 'px';
        p.style.top = clamp(r.top, 0, Math.max(0, innerHeight - 40)) + 'px';
    }

    // ponytail: Pointer Events 一套覆盖鼠标与触摸，桌面 Chromium/Firefox 与移动 Edge 都原生支持。
    // setPointerCapture 让 move/up 始终回到同一元素，手指划出面板也不掉事件
    const DRAG_SLOP = 4;   // px，手指按胶囊时总会抖两下，低于此值仍算"点击"

    function enableDrag() {
        let offset = null;
        const grab = (e) => {
            if (e.target.closest('button') && e.target.id !== 'hlt-pill') return;
            const r = el.panel.getBoundingClientRect();
            offset = { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, moved: false,
                id: e.pointerId, x0: e.clientX, y0: e.clientY };
            e.currentTarget.setPointerCapture(e.pointerId);
            e.preventDefault();
        };
        const move = (e) => {
            if (!offset || e.pointerId !== offset.id) return;
            if (Math.abs(e.clientX - offset.x0) > DRAG_SLOP || Math.abs(e.clientY - offset.y0) > DRAG_SLOP) {
                offset.moved = true;
            }
            el.panel.style.left = clamp(e.clientX - offset.x, 0, Math.max(0, innerWidth - offset.w)) + 'px';
            el.panel.style.top = clamp(e.clientY - offset.y, 0, Math.max(0, innerHeight - 40)) + 'px';
            el.panel.style.right = 'auto';
        };
        const drop = (e) => {
            if (!offset || e.pointerId !== offset.id) return;
            const wasDrag = offset.moved;
            offset = null;
            if (wasDrag) saveLayout();
            else if (el.panel.classList.contains('folded')) toggleFold();  // 点击（非拖动）胶囊才展开
        };
        for (const node of [el.head, el.pill]) {
            node.addEventListener('pointerdown', grab);
            node.addEventListener('pointermove', move);
            node.addEventListener('pointerup', drop);
            node.addEventListener('pointercancel', drop);
        }
        addEventListener('resize', clampIntoView);
        // 手机转屏 / 地址栏收起后视口变了，面板可能整个跑到屏幕外
        addEventListener('orientationchange', () => setTimeout(clampIntoView, 300));
    }

    // inline 的 width/height（resize 拖拽或上次布局留下的）优先级高于 CSS 的 width:auto，
    // 折叠时不清掉的话，胶囊会变成一个展开尺寸的空白块。
    // 展开态尺寸暂存在 dataset 上 —— 不走 localStorage，免得依赖 ResizeObserver 的保存时机
    function applyFoldStyles(folded) {
        const p = el.panel;
        if (folded) {
            // 只有当前真有 inline 尺寸才暂存 —— 页面刚加载时 style 是空的，
            // 无条件写会把 restoreLayout 刚恢复的尺寸抹掉
            if (p.style.width) p.dataset.w = p.style.width;
            if (p.style.height) p.dataset.h = p.style.height;
            p.style.width = '';
            p.style.height = '';
        } else {
            p.style.width = p.dataset.w || '';
            p.style.height = p.dataset.h || '';
        }
    }

    function toggleFold() {
        const folded = el.panel.classList.toggle('folded');
        el.fold.textContent = folded ? '+' : '−';
        if (!folded) el.panel.classList.remove('has-error');
        applyFoldStyles(folded);
        clampIntoView();
        saveLayout();
    }

    // ---------- 初始化 ----------
    function init() {
        totalStats = loadStatsData();
        buildPanel();

        el.run.addEventListener('click', () => running ? stopLottery() : startLottery());
        el.fold.addEventListener('click', toggleFold);
        el.reset.addEventListener('click', resetCurrentData);
        el.clear.addEventListener('click', clearTotalData);
        el.export.addEventListener('click', exportData);
        el['import'].addEventListener('click', () => {
            // 运行中导入会让本轮记账对不上账，先停
            if (running) return addLog('请先停止抽奖再导入数据', 'warning');
            el.file.click();
        });
        el.file.addEventListener('change', () => {
            const f = el.file.files[0];
            el.file.value = '';   // 清空，否则连选同一个文件不触发 change
            if (f) importData(f);
        });
        el.max.addEventListener('click', () => {
            // 点"还能抽 N 次"：切回次数模式并填满
            el['stop-mode'].value = 'count';
            el['stop-value'].value = Math.max(1, updateBalanceDisplay());
            applyStopMode();
        });
        el.interval.addEventListener('change', () => {
            el.interval.value = readInterval() / 1000;
            if (!running) updateProgress();
        });
        el['stop-mode'].addEventListener('change', () => {
            el['stop-value'].value = STOP_DEFAULTS[el['stop-mode'].value]();
            applyStopMode();
        });
        el['stop-value'].addEventListener('change', applyStopMode);
        el.seg.addEventListener('click', (e) => {
            const btn = e.target.closest('button');
            if (!btn) return;
            viewMode = btn.dataset.mode;
            el.seg.querySelectorAll('button').forEach(b => b.classList.toggle('is-on', b === btn));
            updateDisplay();
        });
        el['vip-on'].addEventListener('change', () => {
            setHasVip(el['vip-on'].checked);
            addLog(hasVip ? `已标记账号为 VIP：中到 VIP 折算 ${fmt(VIP_BONUS_BEANS)} 憨豆`
                : '已取消 VIP 标记：中到 VIP 按天数记账', 'info');
        });
        el['vip-date'].addEventListener('change', () => {
            setVipExpiry(el['vip-date'].value);
            addLog(vipExpiry ? `VIP 到期日设为 ${vipExpiry}` : 'VIP 到期日已清空，不会自动失效', 'info');
            vipActive();   // 填了个过去的日期就立刻失效
        });
        el['detail-btn'].addEventListener('click', () => {
            const on = el.panel.classList.toggle('show-detail');
            el['detail-btn'].textContent = on ? '收起 ‹' : '详细 ›';
        });
        el['log-btn'].addEventListener('click', () => {
            const on = el.panel.classList.toggle('show-log');
            el['log-btn'].classList.toggle('is-on', on);
            if (!on) el.panel.classList.remove('has-error');
        });

        new ResizeObserver(() => { if (!running) saveLayout(); }).observe(el.panel);
        addEventListener('beforeunload', (e) => {
            if (running) { e.preventDefault(); e.returnValue = ''; }
        });

        enableDrag();
        restoreLayout();
        if (el.panel.classList.contains('folded')) el.fold.textContent = '+';

        setHasVip(localStorage.getItem(VIP_KEY) === '1');
        setVipExpiry(localStorage.getItem(VIP_EXP_KEY) || '');
        vipActive();   // 上次关页面之后可能已经过期了
        updateBalanceDisplay();
        updateDisplay();
        updateProgress();
        setInterval(() => { if (!running) updateBalanceDisplay(); }, 10000);

        addLog('v2.0 已就绪', 'success');
    }

    // ponytail: 唯一自检 —— 控制台执行 __hltSelfTest() 验证解析与格式化
    window.__hltSelfTest = function () {
        const eq = (a, b, label) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${label}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
        eq(parsePrizeText('恭喜获得 1000 憨豆').value, 1000, 'beans');
        eq(parsePrizeText('上传量 5.5GB').value, 5.5, 'upload float');
        eq(parsePrizeText('VIP 7天').type, 'vip', 'vip');
        eq(parsePrizeText('随机道具').type, 'unknown', 'unknown');
        // 官方规则
        eq(parsePrizeText('彩虹ID 7天').type, 'rainbow', '彩虹ID 走累计字段');
        eq(FIELD_MAP.vip, undefined, 'VIP 不走通用累加');
        eq(VIP_BONUS_BEANS, 1000000, 'VIP 折算额与天数无关');
        // 本地日期，不能用 toISOString（UTC 在东八区会差一天）
        eq(localISO(new Date(2026, 0, 3)), '2026-01-03', '本地日期补零');
        eq(localISO(new Date(2026, 11, 31, 23, 30)), '2026-12-31', '深夜不跨日');
        eq('2026-01-09' < '2026-01-10', true, 'ISO 日期可字符串比较');
        eq(fmtQty(15.5), '15.5', 'upload keeps decimal');      // 别把 5.5GB 舍成 6
        eq(fmtQty(13), '13', 'integer qty');
        eq(parseNum('1,234,567'), 1234567, 'comma balance');   // 1.4 在这里返回 1
        eq(parseNum('abc'), null, 'bad balance');
        eq(fmtSigned(-15500), '−15,500', 'signed');
        eq(fmtCompact(-15500), '−15.5K', 'compact');
        eq(fmtCompact(-9500), '−9.5K', 'compact sub-10k');
        eq(fmtCompact(0), '0', 'compact zero');
        eq(fmtDuration(266), '约 4 分钟', 'eta');
        eq(loadStatsData().totalUploadGB !== undefined, true, 'defaults merged');
        // 导入
        eq(pickTotal({ total: { totalLotteryCount: 5 } }).totalLotteryCount, 5, '取 total 层');
        eq(pickTotal({ totalLotteryCount: 5 }).totalCost, 0, '导入补齐缺失字段');
        eq(pickTotal({ foo: 1 }), null, '非统计文件拒绝');
        eq(pickTotal(null), null, '空文件拒绝');
        const mA = { ...DEFAULT_TOTAL, totalLotteryCount: 2, totalCost: 4000, totalPrizeStats: { '憨豆 500': 2 } };
        const mB = { ...DEFAULT_TOTAL, totalLotteryCount: 3, totalCost: 6000, totalUploadGB: 1.5, totalPrizeStats: { '憨豆 500': 1, 'VIP 7天': 1 } };
        const mg = mergeTotals(mA, mB);
        eq(mg.totalLotteryCount, 5, '合并次数相加');
        eq(mg.totalUploadGB, 1.5, '合并补零字段');
        eq(mg.totalPrizeStats['憨豆 500'], 3, '同名奖品合并');
        eq(mg.totalPrizeStats['VIP 7天'], 1, '新奖品带入');
        eq(mA.totalLotteryCount, 2, '合并不改原对象');

        // 停止条件
        const ctx = (o) => ({ done: 0, balance: 100000, singleCost: 2000, ...o });
        eq(shouldStop('count', 10, ctx({ done: 9 })), null, 'count 未达标继续');
        eq(!!shouldStop('count', 10, ctx({ done: 10 })), true, 'count 达标即停');
        eq(shouldStop('balance', 2000, ctx({ balance: 2000 })), null, '余额刚好够抽一次');
        eq(!!shouldStop('balance', 2000, ctx({ balance: 1999 })), true, '余额不足即停');
        eq(shouldStop('balance', 50000, ctx({ balance: 50000 })), null, '留底阈值未触及');
        eq(!!shouldStop('balance', 50000, ctx({ balance: 49999 })), true, '跌破留底阈值即停');
        // 硬约束：余额不够单次消耗，次数模式也得停，否则会去发必然失败的请求
        eq(!!shouldStop('count', 999, ctx({ balance: 1500 })), true, '次数模式受余额兜底');
        eq(shouldStop('count', 999, ctx({ balance: 2000 })), null, '刚好够抽就继续');
        console.log('✅ __hltSelfTest 全部通过');
        return true;
    };

    init();
})();
