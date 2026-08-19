// ==UserScript==
// @name         HHCLUB 自动抽奖·PLUS
// @namespace    http://tampermonkey.net/
// @version      1.5
// @description  自动执行hhanclub抽奖，支持数据持久化和统计分析
// @author       Timi
// @match        https://hhanclub.net/lucky.php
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

    // ponytail: 站点未中奖文案未知，命中即视为"未中奖"。文案对不上就改这里。
    const NO_WIN_PATTERN = /谢谢参与|未中奖|再接再厉|很遗憾|下次再来/;

    const DEFAULT_TOTAL = {
        totalLotteryCount: 0,
        totalWinCount: 0,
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
        lotteryCount: 0,
        winCount: 0,
        cost: 0,
        beansWon: 0,
        invites: 0,
        rainbowDays: 0,
        vipDays: 0,
        makeupCards: 0,
        uploadGB: 0,
        prizeStats: {}
    });

    // ---------- 运行状态 ----------
    let singleCost = 2000;
    let running = false;
    let lotteryTimer = null;
    let consecutiveErrors = 0;
    let dynamicInterval = 7000;
    let roundStartCount = 0;
    let roundMaxCount = 10;

    let liveBalance = null;   // 本地记账余额
    let lastDomBalance = null;

    let currentStats = emptyCurrent();
    let totalStats = { ...DEFAULT_TOTAL };

    const el = {}; // DOM 引用缓存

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

    function saveLayout() {
        try {
            const p = el.panel;
            localStorage.setItem(LAYOUT_KEY, JSON.stringify({
                left: p.style.left, top: p.style.top,
                width: p.style.width, height: p.style.height,
                collapsed: p.classList.contains('hlt-collapsed')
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
            if (s.width) p.style.width = s.width;
            if (s.height) p.style.height = s.height;
            if (s.collapsed) p.classList.add('hlt-collapsed');
            clampIntoView();
        } catch (_) { /* 忽略损坏的布局数据 */ }
    }

    // ---------- 面板 ----------
    const PANEL_CSS = `
#hlt-panel {
    --hlt-bg: #ffffff;
    --hlt-card: #f8f9fa;
    --hlt-fg: #212529;
    --hlt-muted: #6c757d;
    --hlt-line: #e3e6ea;
    --hlt-primary: #007bff;
    --hlt-green: #28a745;
    --hlt-red: #dc3545;
    --hlt-amber: #ffc107;
    position: fixed; top: 20px; right: 20px;
    width: 330px; min-width: 280px; max-width: 520px;
    background: var(--hlt-bg); color: var(--hlt-fg);
    border: 1px solid var(--hlt-primary); border-radius: 10px;
    box-shadow: 0 6px 20px rgba(0,0,0,.18);
    z-index: 10000;
    font: 12px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", Arial, sans-serif;
    resize: both; overflow: auto;
}
@media (prefers-color-scheme: dark) {
    #hlt-panel {
        --hlt-bg: #24262b; --hlt-card: #2e3138; --hlt-fg: #e6e8eb;
        --hlt-muted: #9aa0a6; --hlt-line: #3a3e46;
        box-shadow: 0 6px 20px rgba(0,0,0,.5);
    }
}
#hlt-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 8px 12px; cursor: move; user-select: none;
    border-bottom: 1px solid var(--hlt-line);
}
#hlt-head strong { color: var(--hlt-primary); font-size: 14px; }
#hlt-toggle {
    background: none; border: none; color: var(--hlt-muted);
    font-size: 16px; line-height: 1; cursor: pointer; padding: 0 4px;
}
#hlt-panel.hlt-collapsed { width: auto; min-width: 0; resize: none; }
#hlt-panel.hlt-collapsed #hlt-body { display: none; }
#hlt-body { padding: 10px 12px 12px; }
.hlt-card {
    background: var(--hlt-card); border-radius: 6px;
    padding: 8px; margin-bottom: 10px;
}
.hlt-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.hlt-row + .hlt-row { margin-top: 5px; }
.hlt-muted { color: var(--hlt-muted); }
#hlt-panel input[type=number] {
    width: 62px; padding: 2px 4px; border: 1px solid var(--hlt-line);
    border-radius: 4px; background: var(--hlt-bg); color: var(--hlt-fg);
}
#hlt-panel select {
    padding: 2px 4px; font-size: 11px; border: 1px solid var(--hlt-line);
    border-radius: 4px; background: var(--hlt-bg); color: var(--hlt-fg);
}
.hlt-btn {
    border: none; border-radius: 4px; cursor: pointer; color: #fff;
    padding: 7px 14px; font-size: 12px;
}
.hlt-btn:disabled { opacity: .55; cursor: not-allowed; }
.hlt-btn-sm { padding: 3px 8px; font-size: 11px; }
.hlt-go { background: var(--hlt-green); }
.hlt-stop { background: var(--hlt-red); }
.hlt-info { background: #17a2b8; }
.hlt-grey { background: var(--hlt-muted); }
.hlt-warn { background: var(--hlt-amber); color: #212529; }
#hlt-progress-wrap {
    height: 3px; background: var(--hlt-line); border-radius: 2px;
    overflow: hidden; margin: 8px 0;
}
#hlt-progress { height: 100%; width: 0; background: var(--hlt-primary); transition: width .3s; }
#hlt-summary {
    display: grid; grid-template-columns: 1fr 1fr; gap: 3px;
    font-size: 11px; margin-bottom: 5px;
}
#hlt-prize-list {
    max-height: 130px; overflow-y: auto; margin-top: 4px;
    border: 1px solid var(--hlt-line); border-radius: 4px; padding: 3px;
    resize: vertical; min-height: 40px; display: none;
}
.hlt-prize-item {
    display: flex; justify-content: space-between; gap: 6px;
    margin: 1px 0; padding: 2px 4px; background: var(--hlt-card);
    border-radius: 3px; font-size: 11px;
}
#hlt-log {
    max-height: 150px; overflow-y: auto; background: var(--hlt-card);
    padding: 5px; border-radius: 4px; font-size: 11px; margin-top: 10px;
}
.hlt-actions { display: flex; justify-content: center; gap: 8px; margin: 8px 0; }
.hlt-sep { border-top: 1px solid var(--hlt-line); padding-top: 10px; margin-top: 10px; }
.hlt-b { font-weight: bold; }
`;

    const PANEL_HTML = `
<div id="hlt-head">
    <strong>🎲 自动抽奖工具</strong>
    <button id="hlt-toggle" title="折叠/展开">−</button>
</div>
<div id="hlt-body">
    <div class="hlt-card">
        <div class="hlt-row">
            <span>💰 憨豆余额: <span id="hlt-balance" class="hlt-b" style="color:var(--hlt-green)">检测中...</span></span>
        </div>
        <div class="hlt-row">
            <span>🎯 单次消耗: <span id="hlt-cost" style="color:var(--hlt-red)">2000</span></span>
            <span>📊 最多可抽: <span id="hlt-max-possible" class="hlt-b" style="color:var(--hlt-primary)">-</span> 次</span>
        </div>
    </div>
    <div class="hlt-row">
        <label for="hlt-interval">抽奖间隔 (秒)</label>
        <span><input type="number" id="hlt-interval" value="7" min="${MIN_INTERVAL}" max="300">
        <span class="hlt-muted" style="font-size:11px">实际 <span id="hlt-cur-interval">7</span>s</span></span>
    </div>
    <div class="hlt-row">
        <label for="hlt-max-count">最大抽奖次数</label>
        <span><input type="number" id="hlt-max-count" value="10" min="1" max="1000">
        <button id="hlt-set-max" class="hlt-btn hlt-btn-sm hlt-info">设为最大</button></span>
    </div>
    <div id="hlt-progress-wrap"><div id="hlt-progress"></div></div>
    <div style="text-align:center">
        <button id="hlt-start" class="hlt-btn hlt-go">开始抽奖</button>
        <button id="hlt-stop" class="hlt-btn hlt-stop" disabled>停止抽奖</button>
    </div>
    <div class="hlt-sep">
        <div class="hlt-row" style="margin-bottom:8px">
            <span class="hlt-muted">状态: <span id="hlt-status" style="color:var(--hlt-green)">等待开始</span></span>
            <select id="hlt-view-mode">
                <option value="current">本次数据</option>
                <option value="total">总计数据</option>
            </select>
        </div>
        <div class="hlt-muted" style="margin-bottom:5px">
            已抽奖: <span id="hlt-count">0</span> 次 | 中奖: <span id="hlt-wins">0</span> 次 | 消耗: <span id="hlt-spent">0</span> 憨豆
        </div>
        <div style="margin-bottom:8px">
            <span class="hlt-muted">盈亏: </span><span id="hlt-profit" class="hlt-b">-</span> 憨豆
            <span class="hlt-muted" style="margin-left:10px">盈亏率: </span><span id="hlt-rate" class="hlt-b">-</span>
        </div>
        <div id="hlt-prize-stats" style="display:none">
            <div class="hlt-row" style="margin-bottom:5px">
                <strong>🎁 奖品统计</strong>
                <button id="hlt-toggle-detail" class="hlt-btn hlt-btn-sm hlt-grey">详细</button>
            </div>
            <div id="hlt-summary">
                <div>💰 获得憨豆: <span id="hlt-beans-won" class="hlt-b" style="color:var(--hlt-green)">0</span></div>
                <div>📧 邀请数: <span id="hlt-invites" class="hlt-b" style="color:var(--hlt-primary)">0</span></div>
                <div>🌈 彩虹ID: <span id="hlt-rainbow" class="hlt-b" style="color:#e83e8c">0</span>天</div>
                <div>🎫 VIP: <span id="hlt-vip" class="hlt-b" style="color:#fd7e14">0</span>天</div>
                <div>📝 补签卡: <span id="hlt-makeup" class="hlt-b" style="color:#6f42c1">0</span>个</div>
                <div>⬆️ 上传量: <span id="hlt-upload" class="hlt-b" style="color:#20c997">0</span>GB</div>
            </div>
            <div id="hlt-prize-list"></div>
        </div>
        <div class="hlt-actions">
            <button id="hlt-reset" class="hlt-btn hlt-btn-sm hlt-warn">重置本次</button>
            <button id="hlt-clear" class="hlt-btn hlt-btn-sm hlt-grey">清空历史</button>
            <button id="hlt-export" class="hlt-btn hlt-btn-sm hlt-info">导出</button>
        </div>
        <div id="hlt-log"></div>
    </div>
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
        for (const id of ['head', 'toggle', 'balance', 'cost', 'max-possible', 'interval',
            'cur-interval', 'max-count', 'set-max', 'progress', 'start', 'stop', 'status',
            'view-mode', 'count', 'wins', 'spent', 'profit', 'rate', 'prize-stats',
            'toggle-detail', 'beans-won', 'invites', 'rainbow', 'vip', 'makeup', 'upload',
            'prize-list', 'reset', 'clear', 'export', 'log']) {
            el[id] = panel.querySelector('#hlt-' + id);
        }
        return panel;
    }

    // ---------- 余额 / 消耗 ----------
    const parseNum = (text) => {
        const n = parseFloat(String(text).replace(/[^\d.]/g, '')); // 去掉千分位逗号
        return isNaN(n) ? null : n;
    };

    function getSingleCost() {
        const node = document.querySelector('.use-bean');
        const n = node && parseNum(node.textContent);
        if (n) {
            singleCost = n;
            el.cost.textContent = singleCost;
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
            addLog('❌ 无法获取憨豆余额 (.bean-number 未找到)', 'error');
            return 0;
        }
        return liveBalance ?? 0;
    }

    function updateBalanceDisplay() {
        const balance = syncBalance();
        const cost = getSingleCost();
        const maxPossible = cost > 0 ? Math.floor(balance / cost) : 0;

        el.balance.textContent = balance.toLocaleString();
        el['max-possible'].textContent = maxPossible.toLocaleString();

        if (!running) {
            const broke = balance < cost;
            el.start.disabled = broke;
            el.start.textContent = broke ? '余额不足' : '开始抽奖';
            el.start.className = broke ? 'hlt-btn hlt-grey' : 'hlt-btn hlt-go';
        }
        return maxPossible;
    }

    // ---------- 日志 ----------
    function addLog(message, type = 'info') {
        if (!el.log) { console.log(message); return; }
        const color = { error: 'var(--hlt-red)', success: 'var(--hlt-green)', warning: 'var(--hlt-amber)' }[type] || 'var(--hlt-muted)';
        const entry = document.createElement('div');
        entry.style.cssText = `margin-bottom:3px;color:${color}`;
        entry.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
        el.log.appendChild(entry);
        el.log.scrollTop = el.log.scrollHeight;
        while (el.log.children.length > 30) el.log.removeChild(el.log.firstChild);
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
    const FIELD_MAP = {
        beans: ['beansWon', 'totalBeansWon'],
        invite: ['invites', 'totalInvites'],
        rainbow: ['rainbowDays', 'totalRainbowDays'],
        vip: ['vipDays', 'totalVipDays'],
        makeup: ['makeupCards', 'totalMakeupCards'],
        upload: ['uploadGB', 'totalUploadGB']
    };

    function recordDraw(prizeText) {
        // 消耗只在真正抽中一次时记账
        currentStats.cost += singleCost;
        currentStats.lotteryCount++;
        totalStats.totalCost += singleCost;
        totalStats.totalLotteryCount++;
        if (liveBalance !== null) liveBalance -= singleCost;

        const prize = parsePrizeText(prizeText);
        const fields = FIELD_MAP[prize.type];
        if (fields) {
            currentStats[fields[0]] += prize.value;
            totalStats[fields[1]] += prize.value;
            if (prize.type === 'beans' && liveBalance !== null) liveBalance += prize.value;
        }

        if (!NO_WIN_PATTERN.test(prizeText)) {
            currentStats.winCount++;
            totalStats.totalWinCount++;
        }

        currentStats.prizeStats[prizeText] = (currentStats.prizeStats[prizeText] || 0) + 1;
        totalStats.totalPrizeStats[prizeText] = (totalStats.totalPrizeStats[prizeText] || 0) + 1;

        saveStatsData();
        updateDisplay();
        updateBalanceDisplay();
        el['prize-stats'].style.display = 'block';
    }

    function updateDisplay() {
        const total = el['view-mode'].value === 'total';
        const d = total ? {
            lotteryCount: totalStats.totalLotteryCount, winCount: totalStats.totalWinCount,
            cost: totalStats.totalCost, beansWon: totalStats.totalBeansWon,
            invites: totalStats.totalInvites, rainbowDays: totalStats.totalRainbowDays,
            vipDays: totalStats.totalVipDays, makeupCards: totalStats.totalMakeupCards,
            uploadGB: totalStats.totalUploadGB, prizeStats: totalStats.totalPrizeStats
        } : currentStats;

        el.count.textContent = d.lotteryCount;
        el.wins.textContent = d.winCount;
        el.spent.textContent = d.cost.toLocaleString();
        el['beans-won'].textContent = d.beansWon.toLocaleString();
        el.invites.textContent = d.invites.toLocaleString();
        el.rainbow.textContent = d.rainbowDays.toLocaleString();
        el.vip.textContent = d.vipDays.toLocaleString();
        el.makeup.textContent = d.makeupCards.toLocaleString();
        el.upload.textContent = d.uploadGB.toLocaleString();

        updateProfitLoss(d);
        updatePrizeList(d);
    }

    function updateProfitLoss(d) {
        const profit = d.beansWon - d.cost;
        el.profit.textContent = (profit > 0 ? '+' : '') + profit.toLocaleString();
        el.profit.style.color = profit > 0 ? 'var(--hlt-green)' : profit < 0 ? 'var(--hlt-red)' : 'var(--hlt-muted)';

        if (d.cost > 0) {
            const rate = profit / d.cost * 100;
            el.rate.textContent = rate.toFixed(1) + '%';
            el.rate.style.color = rate > 0 ? 'var(--hlt-green)' : rate < 0 ? 'var(--hlt-red)' : 'var(--hlt-muted)';
        } else {
            el.rate.textContent = '-';
            el.rate.style.color = 'var(--hlt-muted)';
        }
    }

    function updatePrizeList(d) {
        const list = el['prize-list'];
        list.textContent = '';
        const totalWins = Object.values(d.prizeStats).reduce((s, n) => s + n, 0);
        if (totalWins === 0) {
            const empty = document.createElement('div');
            empty.className = 'hlt-muted';
            empty.style.cssText = 'text-align:center;padding:10px';
            empty.textContent = '暂无奖品数据';
            list.appendChild(empty);
            return;
        }
        Object.entries(d.prizeStats).sort((a, b) => b[1] - a[1]).forEach(([prize, count]) => {
            const item = document.createElement('div');
            item.className = 'hlt-prize-item';
            // textContent 而非 innerHTML —— 奖品文案来自服务端
            const name = document.createElement('span');
            name.style.flex = '1';
            name.textContent = prize;
            const c = document.createElement('span');
            c.style.color = 'var(--hlt-primary)';
            c.textContent = count + '次';
            const p = document.createElement('span');
            p.style.color = 'var(--hlt-green)';
            p.textContent = (count / totalWins * 100).toFixed(1) + '%';
            item.append(name, c, p);
            list.appendChild(item);
        });
    }

    function updateProgress() {
        const done = currentStats.lotteryCount - roundStartCount;
        el.progress.style.width = Math.min(100, done / roundMaxCount * 100) + '%';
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

    function bumpErrors(reason) {
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            addLog(`❌ 连续失败 ${consecutiveErrors} 次（${reason}），已自动停止`, 'error');
            stopLottery();
            return true;
        }
        return false;
    }

    async function performSingleLottery() {
        const done = currentStats.lotteryCount - roundStartCount;
        if (done >= roundMaxCount) {
            addLog(`🎯 本轮达到最大抽奖次数 (${roundMaxCount})，自动停止`, 'info');
            addLog(`📊 会话总计: ${currentStats.lotteryCount} 次抽奖，${currentStats.winCount} 次中奖`, 'info');
            stopLottery();
            return;
        }

        addLog(`🎯 第 ${currentStats.lotteryCount + 1} 次抽奖 (本轮 ${done + 1}/${roundMaxCount}, 间隔 ${dynamicInterval / 1000}s)`, 'info');
        const result = await performLottery();
        if (!running) return; // 请求期间被手动停止

        if (!result.success) {
            bumpErrors(result.error || result.status);
            addLog(`❌ 请求失败: ${result.error || result.status} (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS})`, 'error');
            return;
        }

        const data = result.parsed;
        if (!data) {
            consecutiveErrors = 0;
            addLog(`✅ 抽奖完成，非 JSON 响应: ${result.data.slice(0, 100)}`, 'success');
            return;
        }

        if (data.ret === 0) {
            consecutiveErrors = 0;
            dynamicInterval = readInterval();
            el['cur-interval'].textContent = dynamicInterval / 1000;

            const prizeText = data.data?.prize_text || '未知奖品';
            addLog(`🎉 抽中: ${prizeText}${data.data?.winning_record_id ? ` (ID: ${data.data.winning_record_id})` : ''}`, 'success');
            recordDraw(prizeText);
            updateProgress();
            return;
        }

        const msg = data.msg || '未知错误';
        if (/重复点击|请稍后|频繁/.test(msg)) {
            // 未实际扣豆，不计消耗；退避后重试
            if (bumpErrors(msg)) return;
            if (consecutiveErrors >= 3) {
                dynamicInterval = Math.min(dynamicInterval * 1.5, MAX_INTERVAL_MS);
                el['cur-interval'].textContent = Math.round(dynamicInterval / 1000);
                addLog(`⚠️ ${msg}，间隔已调至 ${Math.round(dynamicInterval / 1000)} 秒`, 'warning');
            } else {
                addLog(`⚠️ ${msg}，稍后重试 (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS})`, 'warning');
            }
        } else if (/次数|用完|余额不足|不足/.test(msg)) {
            addLog(`❌ ${msg}，已停止抽奖`, 'error');
            stopLottery();
        } else {
            if (bumpErrors(msg)) return;
            addLog(`❌ ${msg} (ret=${data.ret}) (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS})`, 'error');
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

    function startLottery() {
        if (running) return;
        roundMaxCount = Math.max(1, parseInt(el['max-count'].value, 10) || 10);
        dynamicInterval = readInterval();
        el.interval.value = dynamicInterval / 1000; // 回写被 clamp 的值
        consecutiveErrors = 0;
        roundStartCount = currentStats.lotteryCount;
        running = true;

        el['cur-interval'].textContent = dynamicInterval / 1000;
        el.status.textContent = '运行中...';
        el.status.style.color = 'var(--hlt-amber)';
        el.start.disabled = true;
        el.stop.disabled = false;
        updateProgress();

        addLog(`🚀 开始抽奖，本轮最大 ${roundMaxCount} 次，间隔 ${dynamicInterval / 1000} 秒`, 'info');
        loop();
    }

    function stopLottery() {
        running = false;
        clearTimeout(lotteryTimer);
        lotteryTimer = null;

        el.status.textContent = '已停止';
        el.status.style.color = 'var(--hlt-red)';
        el.stop.disabled = true;
        el['cur-interval'].textContent = readInterval() / 1000;
        updateBalanceDisplay(); // 内部会按余额恢复 start 按钮状态
        addLog('🛑 抽奖已停止', 'info');
    }

    function resetCurrentData() {
        if (running) return addLog('⚠️ 请先停止抽奖再重置数据', 'warning');
        if (!confirm('确定要重置本次会话的数据吗？')) return;
        currentStats = emptyCurrent();
        roundStartCount = 0;
        updateDisplay();
        updateProgress();
        el['prize-stats'].style.display = 'none';
        addLog('✅ 本次会话数据已重置', 'success');
    }

    function clearTotalData() {
        if (!confirm('确定要清空所有历史数据吗？此操作无法撤销！')) return;
        localStorage.removeItem(STORAGE_KEY);
        totalStats = loadStatsData();
        updateDisplay();
        addLog('✅ 历史数据已清空', 'success');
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
        addLog('📦 统计数据已导出', 'success');
    }

    // ---------- 拖拽 ----------
    const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

    function clampIntoView() {
        const p = el.panel;
        const r = p.getBoundingClientRect();
        if (p.style.left) p.style.left = clamp(r.left, 0, Math.max(0, innerWidth - r.width)) + 'px';
        p.style.top = clamp(r.top, 0, Math.max(0, innerHeight - 40)) + 'px';
    }

    function enableDrag() {
        let offset = null;
        el.head.addEventListener('mousedown', (e) => {
            if (e.target === el.toggle) return;
            const r = el.panel.getBoundingClientRect();
            offset = { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
            e.preventDefault();
        });
        document.addEventListener('mousemove', (e) => {
            if (!offset) return;
            el.panel.style.left = clamp(e.clientX - offset.x, 0, Math.max(0, innerWidth - offset.w)) + 'px';
            el.panel.style.top = clamp(e.clientY - offset.y, 0, Math.max(0, innerHeight - 40)) + 'px';
            el.panel.style.right = 'auto';
        });
        document.addEventListener('mouseup', () => {
            if (offset) { offset = null; saveLayout(); }
        });
        addEventListener('resize', clampIntoView);
    }

    // ---------- 初始化 ----------
    function init() {
        totalStats = loadStatsData();
        buildPanel();

        el.start.addEventListener('click', startLottery);
        el.stop.addEventListener('click', stopLottery);
        el.reset.addEventListener('click', resetCurrentData);
        el.clear.addEventListener('click', clearTotalData);
        el.export.addEventListener('click', exportData);
        el['view-mode'].addEventListener('change', updateDisplay);
        el['set-max'].addEventListener('click', () => {
            el['max-count'].value = updateBalanceDisplay();
        });
        el.interval.addEventListener('change', () => {
            el.interval.value = readInterval() / 1000;
            if (!running) el['cur-interval'].textContent = el.interval.value;
        });
        el['toggle-detail'].addEventListener('click', () => {
            const list = el['prize-list'];
            const show = list.style.display === 'none' || !list.style.display;
            list.style.display = show ? 'block' : 'none';
            el['toggle-detail'].textContent = show ? '隐藏' : '详细';
        });
        el.toggle.addEventListener('click', () => {
            const collapsed = el.panel.classList.toggle('hlt-collapsed');
            el.toggle.textContent = collapsed ? '+' : '−';
            saveLayout();
        });
        new ResizeObserver(() => { if (!running) saveLayout(); }).observe(el.panel);

        addEventListener('beforeunload', (e) => {
            if (running) { e.preventDefault(); e.returnValue = ''; }
        });

        enableDrag();
        restoreLayout();
        if (el.panel.classList.contains('hlt-collapsed')) el.toggle.textContent = '+';

        updateBalanceDisplay();
        updateDisplay();
        setInterval(() => { if (!running) updateBalanceDisplay(); }, 10000);

        addLog('✅ v1.5 已就绪：串行请求、失败自动停、余额本地记账、深色模式', 'success');
    }

    // ponytail: 唯一自检 —— 控制台执行 __hltSelfTest() 验证解析与记账逻辑
    window.__hltSelfTest = function () {
        const eq = (a, b, label) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${label}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
        eq(parsePrizeText('恭喜获得 1000 憨豆').value, 1000, 'beans');
        eq(parsePrizeText('恭喜获得 1000 憨豆').type, 'beans', 'beans type');
        eq(parsePrizeText('上传量 5.5GB').value, 5.5, 'upload float');
        eq(parsePrizeText('VIP 7天').type, 'vip', 'vip');
        eq(parsePrizeText('谢谢参与').type, 'unknown', 'unknown');
        eq(NO_WIN_PATTERN.test('谢谢参与'), true, 'no-win');
        eq(NO_WIN_PATTERN.test('恭喜获得 1000 憨豆'), false, 'win');
        eq(parseNum('1,234,567'), 1234567, 'comma balance');   // 1.4 在这里返回 1
        eq(parseNum('abc'), null, 'bad balance');
        eq(loadStatsData().totalUploadGB !== undefined, true, 'defaults merged');
        console.log('✅ __hltSelfTest 全部通过');
        return true;
    };

    init();
})();
