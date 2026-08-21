// ==UserScript==
// @name         HHCLUB 自动抽奖 · PLUS
// @namespace    hhclub-lottery-plus
// @version      2.6.0
// @description  hhanclub 自动抽奖二次开发版：悬浮控制面板、余额与单抽价自动校准、按次数/按余额双停止条件、到点截止、限流自适应退避、VIP 等级自动识别、抽奖站内信清理、盈亏与奖品分布统计、数据导入导出，一键生成战绩图分享，移动端可用。
// @author       Abu
// @match        https://hhanclub.net/lucky.php*
// @grant        none
// @icon         https://img.remit.ee/api/file/BQACAgUAAyEGAASHRsPbAAKEE2ie35c8Z7uFMM3o7kGs8JLlxdoAA-EZAAKUwPlULub89nlMf6Y2BA.ico
// @run-at       document-idle
// @license      MIT
// @homepageURL  https://github.com/jayceoncynical/hhclub-lottery-plus
// @supportURL   https://greasyfork.org/zh-CN/scripts/592051/feedback
// ==/UserScript==

// 不写 @downloadURL / @updateURL —— greasyfork 发布时会自动注入它自己的那一对，
// 手写一份指向 GitHub 的会和它打架，更新源就不确定了。

/*
 * HHCLUB 自动抽奖 · PLUS —— 二次开发版本
 *
 * 致谢：
 *   - Timqaq —— hhanclub自动抽奖增强版 (v1.4)
 *     https://greasyfork.org/zh-CN/scripts/545932
 *     最初的自动抽奖脚本，本脚本的起点。
 *   - sagirixr —— HHCLUB 自动抽奖 · 情绪价值拉满版 (v1.18.0)
 *     https://greasyfork.org/zh-CN/scripts/591877
 *     借鉴了其中部分交互与统计的思路。
 *
 * 原作以 MIT 许可发布，本版同样以 MIT 许可发布。
 */

(function () {
    'use strict';

    const LOTTERY_PAGE = 'https://hhanclub.net/lucky.php';
    const LOTTERY_API = 'https://hhanclub.net/plugin/lucky-draw';
    const STORAGE_KEY = 'hhanclub_lottery_stats';
    const LAYOUT_KEY = 'hhanclub_lottery_layout';

    const MIN_INTERVAL = 3;          // 秒，低于此值会被服务端判重复点击
    const MAX_INTERVAL_MS = 30000;   // 自适应退避上限
    const MAX_CONSECUTIVE_ERRORS = 10;
    // 限流和接口异常分开计数：混在一起时几次限流叠一次网络抖动就会凑够阈值被误判成接口坏了
    const MAX_RATE_LIMIT_RETRIES = 12;
    const REQUEST_TIMEOUT_MS = 15000;
    const JITTER_RATIO = 0.15;       // 间隔抖动 ±15%，见 nextDelay()
    const CALIBRATE_EVERY = 25;      // 每多少抽回服务端校准一次余额

    // ---------- 站内信清理 ----------
    const MAILBOX_PAGE = 'https://hhanclub.net/messages.php';
    // 白名单式匹配：只有主题里带这几个字的才删。收件箱里还混着「种子被删除」
    // 「憨豆 改变」这类真要看的信，宁可漏删也绝不能误删。
    const MAIL_KEYWORD = '幸运大转盘';
    // 每页显示多少封是用户自己在站点设置里定的（见过设成 10 封的），页数可能很多，
    // 这两个上限只是防站点改版后无限翻下去的兜底
    const MAIL_MAX_PAGES = 600;
    const MAIL_SWEEP_ROUNDS = 20;
    const MAIL_DELETE_CHUNK = 100;   // 一次 POST 提交多少个 id
    const RING_CIRCUMFERENCE = 2 * Math.PI * 26;

    // 站点每次抽奖必出奖品，没有"谢谢参与"这类空奖，所以不统计中奖率（恒为 100%）

    // 官方规则：已是 VIP 或以上等级时中到 VIP，改为奖励憨豆。
    // 金额站点明文印在抽奖页规则里，读不到才用这个兜底 —— 写死的话站点一改就记错账
    const VIP_BONUS_FALLBACK = 1000000;
    // 分享图上单独拎出来炫的「大奖」：VIP，以及大额憨豆（780,000 那档）。
    // ponytail: 写阈值不写 780000 —— 站点调过奖池数字，写死会漏，十万以上就够稀有了
    const JACKPOT_MIN_BEANS = 100000;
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
        totalPrizeStats: {},
        totalJackpotAt: {}     // 简名 -> 每次中奖时刻（ms 升序），分享图横幅逐条列出
    };

    const emptyCurrent = () => ({
        lotteryCount: 0, cost: 0, beansWon: 0, invites: 0, rainbowDays: 0,
        vipDays: 0, makeupCards: 0, uploadGB: 0, prizeStats: {}, jackpotAt: {}
    });


    // ---------- 运行状态 ----------
    let singleCost = 2000;
    let running = false;
    let lotteryTimer = null;
    let consecutiveErrors = 0;
    let rateLimitStreak = 0;
    let drawsSinceCalibration = 0;
    let calibrating = false;
    let vipSwapBeans = 0;     // 0 = 还没从页面读到，用 VIP_BONUS_FALLBACK
    let mailAuto = false;     // 挂机时顺手清抽奖站内信
    let cleaningMail = false; // 清信是异步的，加把锁免得自动清和手动清撞一起
    let mailCleaned = 0;
    let dynamicInterval = 7000;
    let roundStartCount = 0;
    let stopMode = 'count';   // count | balance
    let stopValue = 10;
    let deadline = null;   // 截止时间戳（ms），null = 不设
    let viewMode = 'current';

    let liveBalance = null;   // 本地记账余额
    let lastDomBalance = null;
    let lastDomCost = null;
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

    // 合并默认值，避免旧版本缺字段导致 undefined + n = NaN。
    // 两个 map 必须新建：展开 DEFAULT_TOTAL 只是浅拷贝，直接用会把统计写进默认值本身，
    // 清空历史后再 load 又把它端回来
    // 时刻表来自 localStorage / 导入文件，形状不可信：只留数字，2.5.0 中间态存的单个数字也认
    const toTimes = (v) => Array.isArray(v) ? v.filter((n) => typeof n === 'number')
        : typeof v === 'number' ? [v] : [];
    const normJackpotAt = (m) => Object.fromEntries(
        Object.entries(m || {}).map(([label, v]) => [label, toTimes(v).sort((x, y) => x - y)]));

    const withDefaults = (t) => ({
        ...DEFAULT_TOTAL, ...t,
        totalPrizeStats: { ...(t && t.totalPrizeStats) },
        totalJackpotAt: normJackpotAt(t && t.totalJackpotAt)
    });

    function loadStatsData() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) return withDefaults(JSON.parse(raw));
        } catch (error) {
            console.error('加载数据失败:', error);
        }
        return withDefaults();
    }

    // 本地日期（不用 toISOString —— 那是 UTC，东八区会差一天）
    const localISO = (d = new Date()) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    // 大奖中奖时刻，分享图上精确到分钟就够："08-21 17:20"
    const fmtWhen = (ts) => {
        const t = new Date(ts), p2 = (n) => String(n).padStart(2, '0');
        return `${p2(t.getMonth() + 1)}-${p2(t.getDate())} ${p2(t.getHours())}:${p2(t.getMinutes())}`;
    };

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

    /* 「VIP 或以上等级」指 NexusPHP 的 class。站点能把等级名字改得面目全非
       （本站叫「俺不中类」），但等级图标还是标准文件名，所以按图标判。
       查得到就是事实，不用再靠用户手动勾 —— 勾错了 100 万憨豆就记错账。 */
    const CLASS_RANK = {
        user: 1, power: 2, elite: 3, crazy: 4, insane: 5, veteran: 6,
        extreme: 7, ultimate: 8, nexusmaster: 9, vip: 10, retiree: 11,
        uploader: 12, moderator: 13, coadministrator: 14,
        administrator: 15, sysop: 16, staffleader: 17
    };

    // 返回 true/false，查不出来返回 null（保留用户手动标记）
    async function detectVipOrAbove() {
        try {
            const cp = await fetch('/usercp.php', { credentials: 'same-origin' });
            if (!cp.ok) return null;
            const id = (await cp.text()).match(/userdetails\.php\?id=(\d+)/)?.[1];
            if (!id) return null;

            const page = await fetch(`/userdetails.php?id=${id}`, { credentials: 'same-origin' });
            if (!page.ok) return null;
            const icon = (await page.text()).match(/等级[：:][\s\S]{0,300}?pic\/(\w+)\.(?:gif|png|svg|webp)/i)?.[1];
            const rank = icon && CLASS_RANK[icon.toLowerCase()];
            return rank ? rank >= CLASS_RANK.vip : null;
        } catch (_) {
            return null;   // 站点改版 / 断网：静默退回手动标记
        }
    }

    // 到期日当天仍算有效；过期就自动翻回无 VIP，否则会一直按折算额记账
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
                folded,
                // 顺手存进同一份布局里 —— 天天用的几个值，每次刷新回默认很烦
                interval: el.interval.value, stopMode: el['stop-mode'].value, stopValue: el['stop-value'].value,
                deadline: el.deadline.value,
                mailAuto
            }));
        } catch (_) { /* 隐私模式下 localStorage 可能不可写 */ }
    }

    function restoreLayout() {
        try {
            const s = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
            if (!s) return;
            const p = el.panel;
            if (s.interval) el.interval.value = s.interval;
            if (s.stopMode) el['stop-mode'].value = s.stopMode;
            if (s.stopValue) el['stop-value'].value = s.stopValue;
            if (s.deadline) el.deadline.value = s.deadline;
            mailAuto = !!s.mailAuto;
            el['mail-auto'].checked = mailAuto;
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
    // 「豆机」—— 面板是这台机器的控制头：焙豆棕黑机身、黄铜仪表、凹陷读数窗。
    // 一条规则贯穿全局：凹陷 = 读数（余额窗、指标带），平面 = 可输入（控制格、按钮）。
    // 换皮肤只改下面 #hlt-panel 那两段变量，DOM 结构不动。
    const PANEL_CSS = `
#hlt-panel{
    /* 三层要拉得开：card 贴着 bg（轻、可输入），well 明显更深（重、只读）。
       三个色挨太近的话凹陷读不出来，整块会塌成一片米色。
       浅色的强调色压到 #8a5d0c —— 更亮的黄铜在米底上撑不住 11px 小字的对比度 */
    --p-bg:#faf7f1; --p-card:#eee7db; --p-well:#ddd4c4; --p-fg:#241c16; --p-muted:#625851;
    --p-line:#d9cfbe; --p-track:#c9bba5;
    --p-accent:#8a5d0c; --p-accent-soft:rgba(138,93,12,.14); --p-accent-fg:#fff;
    --p-danger:#c4402c; --p-danger-soft:rgba(196,64,44,.10); --p-gain:#2f7d5e;
    --p-seg-on:#fffdf9; --p-border:.5px solid #d8cec0;
    /* 凹陷 = 内阴影 + 顶边高光。浅色高光是白，深色是极淡暖白，两套主题都读得出"嵌进去" */
    --p-inset:inset 0 2px 5px rgba(72,50,22,.22),inset 0 1px 0 rgba(255,255,255,.5);
    --p-lift:inset 0 1px 0 rgba(255,255,255,.28);
    --p-shadow:0 2px 6px rgba(58,40,18,.07),0 12px 34px rgba(58,40,18,.14);
    --p-mono:ui-monospace,"SF Mono","Cascadia Mono","Segoe UI Mono",Consolas,"DejaVu Sans Mono",monospace;
    position:fixed; top:20px; right:20px; width:320px; min-width:288px; max-width:460px;
    /* 详细层全开时面板可达 ~760px；没有这条上限，overflow:auto 永远不触发，
       底部操作按钮会被挤出视口够不着 */
    max-height:calc(100vh - 40px);
    background:var(--p-bg); color:var(--p-fg);
    border:var(--p-border); border-radius:14px; box-shadow:var(--p-shadow);
    z-index:2147483000; resize:both; overflow:auto; color-scheme:light;
    font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
    transition:box-shadow .3s,border-color .3s;
}
@media (prefers-color-scheme:dark){
    #hlt-panel{
        --p-bg:#211b17; --p-well:#15100d; --p-card:#2b2320; --p-fg:#f2ebe1; --p-muted:#9d9086;
        --p-line:#382e28; --p-track:#31271f;
        --p-accent:#d9a441; --p-accent-soft:rgba(217,164,65,.16); --p-accent-fg:#1a1310;
        --p-danger:#f0745c; --p-danger-soft:rgba(240,116,92,.14); --p-gain:#5fb896;
        --p-seg-on:#3a312b; --p-border:.5px solid #3c322b;
        --p-inset:inset 0 2px 5px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.05);
        --p-lift:inset 0 1px 0 rgba(255,255,255,.16);
        --p-shadow:0 2px 6px rgba(0,0,0,.34),0 14px 40px rgba(0,0,0,.46);
        color-scheme:dark;   /* 让原生 date/checkbox 跟着变暗，否则日历图标是黑的 */
    }
}
#hlt-panel *{box-sizing:border-box}
/* 不要在这里设 background —— "#hlt-panel button" 特异性高于 "#hlt-run"，会盖掉按钮自己的底色 */
#hlt-panel button{font-family:inherit;cursor:pointer;border:none;color:inherit}
#hlt-panel input{font-family:inherit}
/* 键盘焦点必须看得见。各控件的 outline:none 一律写成 :focus:not(:focus-visible)，
   否则它们的特异性高于这条，键盘用户永远看不到焦点框 */
#hlt-panel :focus-visible{outline:2px solid var(--p-accent);outline-offset:2px;border-radius:4px}

#hlt-head{display:flex;align-items:center;justify-content:space-between;
    padding:10px 14px;border-bottom:1px solid var(--p-line);cursor:move;user-select:none}
#hlt-head .t{display:flex;align-items:center;gap:7px;font-size:12px;font-weight:600;letter-spacing:.06em}
#hlt-dot{width:7px;height:7px;border-radius:50%;background:var(--p-muted);flex:none;transition:background .2s}
#hlt-panel.is-running #hlt-dot{background:var(--p-accent);animation:hlt-pulse 2s ease-in-out infinite}
#hlt-panel.has-error #hlt-dot{background:var(--p-danger);animation:none}
@keyframes hlt-pulse{0%,100%{box-shadow:0 0 0 0 var(--p-accent-soft)}50%{box-shadow:0 0 0 4px var(--p-accent-soft)}}
/* grayscale —— 底部一排里 📷 🗑 是彩色 emoji，↺ ↓ ↑ ☰ 是单色字形，
   混在一起像贴纸。抽成灰的收进同一套语气，hover 时才还原颜色 */
.hlt-ico{background:none;color:var(--p-muted);font-size:14px;line-height:1;padding:4px 7px;border-radius:6px;
    filter:grayscale(1);opacity:.72;transition:background .15s,color .15s,filter .15s,opacity .15s}
.hlt-ico:hover{background:var(--p-card);color:var(--p-fg);filter:none;opacity:1}
.hlt-ico.is-on{background:var(--p-card);color:var(--p-accent);filter:none;opacity:1}
#hlt-body{padding:14px}

/* 读数窗 —— 面板唯一有厚度的地方，余额、进度环、扫描线都住在里面 */
#hlt-well{position:relative;overflow:hidden;background:var(--p-well);border-radius:10px;
    padding:11px 13px 13px;box-shadow:var(--p-inset)}
#hlt-hero{display:flex;align-items:center;justify-content:space-between;gap:12px}
.hlt-hl{font-size:10px;color:var(--p-muted);letter-spacing:.06em}
#hlt-balance{cursor:pointer;font-family:var(--p-mono);font-size:28px;font-weight:600;line-height:1.1;
    letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin-top:3px}
#hlt-hero-sub{font-size:11px;color:var(--p-muted);margin-top:4px}
/* 可点提示交给虚下划线，字保持本色 —— 黄铜在窗底色上撑不住 11px 的对比度，
   而且这行是参考信息，本来也不该抢戏 */
#hlt-max{color:var(--p-fg);font-weight:600;cursor:pointer;border-bottom:1px dashed var(--p-accent)}
#hlt-ring{width:58px;height:58px;flex:none}
#hlt-ring .bg{fill:none;stroke:var(--p-track);stroke-width:5}
#hlt-ring .fg{fill:none;stroke:var(--p-accent);stroke-width:5;stroke-linecap:round;
    transform:rotate(-90deg);transform-origin:32px 32px;transition:stroke-dashoffset .3s}
#hlt-ring .n{fill:var(--p-fg);font-family:var(--p-mono);font-size:15px;font-weight:600;text-anchor:middle}
#hlt-ring .d{fill:var(--p-muted);font-family:var(--p-mono);font-size:8px;text-anchor:middle}

/* 签名元素：读数窗底边的黄铜扫描线，走满一条 = 一次抽奖间隔，抽一次归零。
   动画时长由 armTick() 按本次真实 delay 写进 style，这里只负责跑。
   不新增计时器，也不占额外高度（absolute 贴在窗内底边） */
#hlt-tick{position:absolute;left:0;bottom:0;height:3px;width:0;pointer-events:none;
    border-radius:0 2px 2px 0;opacity:.9;
    background:linear-gradient(90deg,transparent,var(--p-accent))}
@keyframes hlt-sweep{from{width:0}to{width:100%}}
#hlt-panel:not(.is-running) #hlt-tick{animation:none!important;width:0}

/* 大奖：读数窗内发黄铜光 + 面板描金。中大奖是这脚本唯一值得庆祝的事件，只闪这一下 */
@keyframes hlt-flash{
    0%,100%{box-shadow:var(--p-inset)}
    20%{box-shadow:var(--p-inset),inset 0 0 0 2px var(--p-accent),inset 0 0 26px var(--p-accent-soft)}
    65%{box-shadow:var(--p-inset),inset 0 0 0 1px var(--p-accent-soft)}
}
#hlt-panel.jackpot-hit #hlt-well{animation:hlt-flash 1.4s ease-out}
#hlt-panel.jackpot-hit{border-color:var(--p-accent);box-shadow:var(--p-shadow),0 0 0 1px var(--p-accent)}

/* 本轮进度只由进度环表达 —— 原来还有一条 #hlt-bar 横条，环、条、文字三处说同一件事，
   删掉横条后扫描线独占"窗底那条线"这个位置，看见它动就知道在跑 */
#hlt-barmeta{display:flex;justify-content:space-between;gap:8px;font-size:10px;color:var(--p-muted);
    margin-top:10px;font-variant-numeric:tabular-nums}
#hlt-barmeta span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* controls —— 平面，跟凹陷的读数区分开：能改的和只能看的长得不一样 */
#hlt-ctl{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:13px 0 10px}
#hlt-ctl label{display:flex;align-items:center;gap:6px;font-size:10px;color:var(--p-muted);
    letter-spacing:.06em;background:var(--p-card);border-radius:8px;padding:7px 10px}
#hlt-ctl label>span{flex:none;white-space:nowrap}
/* 模式选择器融进输入格，保留原生下拉箭头当作"可点"的提示 */
#hlt-ctl select{flex:none;max-width:62px;background:none;border:none;color:var(--p-muted);
    font-family:inherit;font-size:10px;letter-spacing:.06em;padding:0;cursor:pointer}
#hlt-ctl select:focus:not(:focus-visible){outline:none}
#hlt-ctl select:disabled{opacity:.6;cursor:not-allowed}
#hlt-ctl input{flex:1;width:100%;min-width:0;background:none;border:none;color:var(--p-fg);text-align:right;
    font-family:var(--p-mono);font-size:13px;font-weight:600;padding:0;
    font-variant-numeric:tabular-nums;-moz-appearance:textfield}
#hlt-ctl input::-webkit-outer-spin-button,#hlt-ctl input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
#hlt-ctl input:focus:not(:focus-visible){outline:none}
#hlt-ctl em{font-style:normal;font-size:10px;flex:none}
#hlt-dl{grid-column:1/-1}
#hlt-dl input{font-size:12px;font-weight:500}
#hlt-run{width:100%;padding:10px;border-radius:8px;font-size:13px;font-weight:600;letter-spacing:.06em;
    background:var(--p-accent);color:var(--p-accent-fg);box-shadow:var(--p-lift);
    transition:filter .15s,background .15s,box-shadow .15s}
#hlt-run:hover:not(:disabled){filter:brightness(1.08)}
#hlt-run:active:not(:disabled){filter:brightness(.94);box-shadow:none}
/* 运行中改成描边凹陷态：主行动已经发生了，按钮该退回背景里 */
#hlt-run.is-stop{background:var(--p-danger-soft);color:var(--p-danger);
    box-shadow:inset 0 0 0 1px var(--p-danger)}
#hlt-run:disabled{background:var(--p-card);color:var(--p-muted);box-shadow:none;cursor:not-allowed}

/* stats */
#hlt-sec{border-top:1px solid var(--p-line);margin-top:14px;padding-top:12px}
#hlt-sechead{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
#hlt-seg{display:flex;background:var(--p-card);border-radius:8px;padding:2px}
#hlt-seg button{background:none;color:var(--p-muted);font-size:11px;padding:3px 11px;border-radius:7px;
    transition:background .15s,color .15s}
#hlt-seg button.is-on{background:var(--p-seg-on);color:var(--p-fg);font-weight:600;box-shadow:0 1px 2px rgba(58,40,18,.12)}
#hlt-detail-btn{background:none;color:var(--p-accent);font-size:11px;padding:0}
/* 指标：一整条凹陷仪表带，2×2 用 hairline 十字分隔。四张独立灰卡太碎，
   而且格子自带底色会盖住容器的 inset 阴影 —— 所以单元格不设 background，让阴影透上来 */
#hlt-metrics{display:grid;grid-template-columns:1fr 1fr;background:var(--p-well);
    border-radius:8px;overflow:hidden;box-shadow:var(--p-inset)}
.hlt-m{padding:9px 11px;min-width:0;border-top:1px solid var(--p-line)}
.hlt-m:nth-child(-n+2){border-top:none}
.hlt-m:nth-child(2n){border-left:1px solid var(--p-line)}
.hlt-m .l{font-size:10px;color:var(--p-muted);letter-spacing:.06em}
.hlt-m .v{font-family:var(--p-mono);font-size:15px;font-weight:600;margin-top:2px;
    font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* 单位退回正文字体：等宽的"次""%"比数字还宽，会把值挤出格子 */
.hlt-m .v small{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;
    font-size:10px;font-weight:400;color:var(--p-muted);margin-left:2px}
.hlt-m .v.neg{color:var(--p-danger)}
.hlt-m .v.pos{color:var(--p-gain)}

/* 奖品统计：比指标带轻一级 —— 无底色，纯两列文字，零值淡出 */
#hlt-prizes{display:grid;grid-template-columns:1fr 1fr;gap:0 12px;
    margin-top:11px;padding-top:10px;border-top:1px solid var(--p-line)}
.hlt-pv{display:flex;align-items:baseline;justify-content:space-between;gap:6px;
    font-size:11px;padding:3px 0;min-width:0}
.hlt-pv span{color:var(--p-muted);white-space:nowrap}
.hlt-pv b{font-family:var(--p-mono);font-weight:600;font-variant-numeric:tabular-nums;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hlt-pv.zero b{color:var(--p-muted);font-weight:400}

#hlt-vip-row,#hlt-mail-row{display:flex;align-items:center;justify-content:space-between;gap:8px;
    margin-top:9px;padding-top:9px;border-top:1px dashed var(--p-line);
    font-size:11px;color:var(--p-muted)}
#hlt-mail-row{margin-top:7px;padding-top:7px;border-top:none}
#hlt-vip-row label,#hlt-mail-row label{display:flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap}
#hlt-vip-row input[type=checkbox],#hlt-mail-row input[type=checkbox]{margin:0;cursor:pointer;accent-color:var(--p-accent)}
#hlt-mail-purge{flex:none;background:var(--p-card);border:none;border-radius:6px;color:var(--p-muted);
    cursor:pointer;font:inherit;padding:3px 9px}
#hlt-mail-purge:hover:not(:disabled){color:var(--p-danger);background:var(--p-danger-soft)}
#hlt-mail-purge:disabled{cursor:default;opacity:.6}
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
.hlt-pz .b{flex:1;min-width:0;height:6px;background:var(--p-track);border-radius:3px;overflow:hidden}
/* 普通奖品的条是中性灰 —— 黄铜留给真正值钱的那几行，强调色遍地就等于没有强调色 */
.hlt-pz .b i{display:block;height:100%;background:var(--p-muted);border-radius:3px;opacity:.55}
.hlt-pz .c{width:26px;flex:none;text-align:right;font-family:var(--p-mono);font-variant-numeric:tabular-nums}
.hlt-pz .p{width:44px;flex:none;text-align:right;font-family:var(--p-mono);
    font-variant-numeric:tabular-nums;color:var(--p-muted)}
/* 大奖（VIP / 大额憨豆）黄铜一行，和分享图上的横幅同色 */
.hlt-pz.hot .n,.hlt-pz.hot .c,.hlt-pz.hot .p{color:var(--p-accent);font-weight:600}
.hlt-pz.hot .b i{background:var(--p-accent);opacity:1}

#hlt-log{margin-top:12px;padding-top:10px;border-top:1px solid var(--p-line);display:none;
    max-height:132px;overflow-y:auto}
#hlt-panel.show-log #hlt-log{display:block}
.hlt-lg{font-size:10px;color:var(--p-muted);margin-bottom:3px;
    font-family:var(--p-mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hlt-lg.ok{color:var(--p-gain)}
.hlt-lg.warn{color:var(--p-accent)}
.hlt-lg.err{color:var(--p-danger)}

#hlt-foot{display:flex;align-items:center;gap:2px;margin-top:12px;padding-top:10px;border-top:1px solid var(--p-line)}
#hlt-foot .sp{flex:1}

/* 折叠态 */
#hlt-pill{display:none;align-items:center;gap:8px;padding:9px 14px;font-family:var(--p-mono);
    font-size:12px;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;
    cursor:pointer;user-select:none}
#hlt-pill .sep{width:1px;height:11px;background:var(--p-line)}
/* 灯的颜色交给 CSS，别写死在 JS 里 —— 换主题时只想改一处 */
#hlt-dot-pill{width:7px;height:7px;border-radius:50%;background:var(--p-muted);flex:none;transition:box-shadow .2s}
#hlt-dot-pill.on{background:var(--p-accent);box-shadow:0 0 0 3px var(--p-accent-soft)}
#hlt-pill-profit{color:var(--p-danger)}
#hlt-pill-profit.pos{color:var(--p-gain)}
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
    #hlt-run{padding:13px}
    #hlt-ctl input,#hlt-ctl select{font-size:16px}  /* <16px 会触发移动端输入自动放大 */
    #hlt-log{max-height:160px}
}

/* 动效一律可关。扫描线在 reduce 下停在 0 宽 —— 它是装饰，
   真正的信息（间隔秒数）始终以文字写在 #hlt-eta 里 */
@media (prefers-reduced-motion:reduce){
    /* 要带上 #hlt-panel 自身 —— "* " 只覆盖后代，面板本体的 box-shadow 过渡会漏网 */
    #hlt-panel,#hlt-panel *,#hlt-share-mask,#hlt-share-mask *{
        animation:none!important;transition:none!important}
}

/* 分享弹层：面板自己 overflow:auto，全屏遮罩放里面会被裁掉，只能挂 body */
#hlt-share-mask{position:fixed;inset:0;z-index:2147483100;display:flex;flex-direction:column;
    align-items:center;justify-content:center;gap:12px;padding:20px;background:rgba(24,17,11,.74);
    font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
#hlt-share-mask img{max-width:min(420px,88vw);max-height:70vh;border-radius:12px;
    box-shadow:0 16px 48px rgba(0,0,0,.5);display:block}
#hlt-share-mask .btns{display:flex;gap:8px}
#hlt-share-mask button{font:inherit;font-weight:600;cursor:pointer;border:none;border-radius:8px;
    padding:9px 16px;background:#f5f2ec;color:#241c16}
#hlt-share-mask button.k{background:#c08b2a;color:#1a1310}
#hlt-share-mask .tip{color:rgba(245,242,236,.7);font-size:11px}
`;

    const PANEL_HTML = `
<div id="hlt-head">
    <span class="t"><i id="hlt-dot"></i>自动抽奖</span>
    <button id="hlt-fold" class="hlt-ico" title="折叠">−</button>
</div>
<div id="hlt-body">
    <div id="hlt-well">
        <div id="hlt-hero">
            <div>
                <div class="hlt-hl">憨豆余额</div>
                <div id="hlt-balance" title="点击回服务端校准余额">—</div>
                <div id="hlt-hero-sub">单次 <span id="hlt-cost">2,000</span> · 还能抽 <span id="hlt-max" title="点击填入次数">—</span> 次</div>
            </div>
            <svg id="hlt-ring" viewBox="0 0 64 64" aria-hidden="true">
                <circle cx="32" cy="32" r="26" class="bg"></circle>
                <circle cx="32" cy="32" r="26" class="fg" stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(1)}" stroke-dashoffset="${RING_CIRCUMFERENCE.toFixed(1)}"></circle>
                <text x="32" y="34" class="n" id="hlt-ring-n">0</text>
                <text x="32" y="44" class="d" id="hlt-ring-d">/10</text>
            </svg>
        </div>
        <div id="hlt-barmeta"><span id="hlt-round">未开始</span><span id="hlt-eta">间隔 7s</span></div>
        <i id="hlt-tick" aria-hidden="true"></i>
    </div>

    <div id="hlt-ctl">
        <label><span>间隔</span><input type="number" inputmode="numeric" id="hlt-interval" value="7" min="${MIN_INTERVAL}" max="300"><em>秒</em></label>
        <label title="抽到什么条件为止">
            <select id="hlt-stop-mode">
                <option value="count">次数</option>
                <option value="balance">余额</option>
            </select>
            <input type="number" inputmode="numeric" id="hlt-stop-value" value="10"><em id="hlt-stop-unit">次</em>
        </label>
        <label id="hlt-dl" title="到这个时间无条件停止，留空表示不设">
            <span>截止</span><input type="datetime-local" id="hlt-deadline">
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
        <div id="hlt-mail-row">
            <label title="挂机时顺手清掉标题含「${MAIL_KEYWORD}」的站内信，其它信一封不动">
                <input type="checkbox" id="hlt-mail-auto">自动清理抽奖站内信
            </label>
            <button id="hlt-mail-purge" title="扫描整个收件箱，确认后删除全部抽奖通知">立即清空</button>
        </div>
        <div id="hlt-detail"></div>
    </div>

    <div id="hlt-log"></div>

    <div id="hlt-foot">
        <button id="hlt-reset" class="hlt-ico" title="重置本次数据">↺</button>
        <button id="hlt-share" class="hlt-ico" title="把当前视图（本次/总计）生成一张战绩图">📷</button>
        <button id="hlt-export" class="hlt-ico" title="导出统计 JSON">↓</button>
        <button id="hlt-import" class="hlt-ico" title="导入统计 JSON（与现有数据合并）">↑</button>
        <input type="file" id="hlt-file" accept="application/json,.json" hidden>
        <button id="hlt-clear" class="hlt-ico" title="清空历史数据">🗑</button>
        <span class="sp"></span>
        <button id="hlt-log-btn" class="hlt-ico" title="日志">☰</button>
    </div>
</div>
<div id="hlt-pill" title="点击展开">
    <i id="hlt-dot-pill"></i>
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
            'tick', 'round', 'eta', 'interval', 'stop-mode', 'stop-value', 'stop-unit', 'deadline', 'run', 'seg', 'detail-btn', 'detail',
            'm-count', 'm-cost', 'm-profit', 'm-rate', 'prizes', 'vip-on', 'vip-date', 'log', 'log-btn', 'reset', 'export', 'clear', 'share',
            'pill', 'pill-progress', 'pill-profit', 'import', 'file', 'mail-auto', 'mail-purge']) {
            el[id] = panel.querySelector('#hlt-' + id);
        }
        el.ringFg = panel.querySelector('#hlt-ring .fg');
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
    // 同 syncBalance 的规则：DOM 数字自己变了才采信，否则静态页面会把校准来的新价冲掉
    function getSingleCost() {
        const n = parseNum(document.querySelector('.use-bean')?.textContent ?? '');
        if (n > 0 && n !== lastDomCost) {
            lastDomCost = n;
            singleCost = n;
            el.cost.textContent = fmt(singleCost);
        }
        return singleCost;
    }

    // 折算金额印在抽奖页规则里：「当中奖 [VIP] 时，如果用户已经是 VIP 或以上等级，奖励憨豆： 1000000」
    function parseVipSwapBeans(doc) {
        const m = (doc.body?.textContent || '').match(/当中奖\s*\[?\s*VIP\s*\]?[^当]{0,80}?奖励憨豆[：:]\s*([\d,]+)/i);
        const n = m && parseNum(m[1]);
        return n > 0 ? n : 0;
    }

    const vipBonus = () => vipSwapBeans || VIP_BONUS_FALLBACK;

    // ponytail: 挂机几百抽期间站点可能调价，.use-bean 是静态的读不到新价。
    // 用旧价算停止条件会守不住保留线，所以校准时顺手换掉。
    function adoptSingleCost(cost) {
        if (!(cost > 0) || Math.round(cost) === singleCost) return;
        const before = singleCost;
        singleCost = Math.round(cost);
        el.cost.textContent = fmt(singleCost);
        // 对齐 DOM：不然下一拍 getSingleCost() 会拿页面上的旧价把新价冲掉
        const dom = parseNum(document.querySelector('.use-bean')?.textContent ?? '');
        if (dom !== null) lastDomCost = dom;
        addLog(`站点把单次消耗从 ${fmt(before)} 调成了 ${fmt(singleCost)} 憨豆`, 'warning');
    }

    // ponytail: 本地记账会漂 —— 做种收益、别人赠送、别的标签页花豆，脚本都看不见。
    // 每 CALIBRATE_EVERY 抽拉一次 lucky.php 拿权威余额，顺手刷新单抽价和 VIP 折算额。
    async function calibrateBalance(quiet) {
        if (calibrating) return false;
        calibrating = true;
        try {
            const res = await fetch(LOTTERY_PAGE, { credentials: 'same-origin', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const doc = new DOMParser().parseFromString(await res.text(), 'text/html');

            const swap = parseVipSwapBeans(doc);
            if (swap) vipSwapBeans = swap;
            adoptSingleCost(parseNum(doc.querySelector('.use-bean')?.textContent ?? ''));

            const authoritative = parseNum(doc.querySelector('.bean-number')?.textContent ?? '');
            if (authoritative === null) throw new Error('页面没有 .bean-number');

            const drift = liveBalance === null ? 0 : authoritative - liveBalance;
            liveBalance = authoritative;
            // 同 adoptSingleCost：把 lastDomBalance 对到 DOM 当前值，
            // 否则下一次 syncBalance() 会用永不更新的页面数字覆盖刚拉回来的权威值
            const dom = parseNum(document.querySelector('.bean-number')?.textContent ?? '');
            if (dom !== null) lastDomBalance = dom;

            drawsSinceCalibration = 0;
            updateBalanceDisplay();
            if (!quiet || Math.abs(drift) >= 1) {
                addLog(`余额已校准：${fmt(authoritative)}${Math.abs(drift) >= 1 ? `（本地估算差 ${fmtSigned(drift)}）` : ''}`, 'info');
            }
            return true;
        } catch (error) {
            // 校准在挂机路径上，失败只记一笔继续用估算，不能把循环带崩
            if (!quiet) addLog(`余额校准失败：${error.message}，继续用本地估算`, 'warning');
            return false;
        } finally {
            calibrating = false;
        }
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
    // 接口偶尔把中文回成 \uXXXX 字面量。不解码就会照原样存进统计，同一个奖品裂成两行
    const decodeUnicode = (s) => /\\u[\da-f]{4}/i.test(s)
        ? s.replace(/\\u([\da-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
        : s;

    function parsePrizeText(prizeText) {
        const rules = [
            [/魔力|憨豆/, 'beans', '憨豆', '', /(\d+)/],
            [/邀请/, 'invite', '邀请', '', /(\d+)/],
            [/彩虹/, 'rainbow', '彩虹ID', '天', /(\d+)/],
            [/VIP/i, 'vip', 'VIP', '天', /(\d+)/],
            [/补签卡/, 'makeup', '补签卡', '个', /(\d+)/],
            [/改名卡/, 'rename', '改名卡', '张', /(\d+)/],   // 不进汇总卡片，但明细里能认出来
            [/上传量/, 'upload', '上传量', 'GB', /(\d+(?:\.\d+)?)\s*GB/i]
        ];
        for (const [test, type, name, unit, num] of rules) {
            if (!test.test(prizeText)) continue;
            const m = prizeText.match(num);
            if (m) return { type, name, unit, value: parseFloat(m[1]) };
        }
        return { type: 'unknown', name: prizeText, value: 0, unit: '' };
    }

    // 简名标签："恭喜获得 500 憨豆" → "憨豆 500"。聚合、分布、大奖时间三处必须同一份 key
    const prizeLabel = (p, raw) => p.type === 'unknown' ? raw : `${p.name} ${p.value}${p.unit}`;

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
                // 已是 VIP 或以上等级 → 按站点公布的金额折算憨豆，进盈亏
                addBeans(vipBonus());
                addLog(`已有 VIP，本次按官方规则折算 ${fmt(vipBonus())} 憨豆`, 'success');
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

        const prize = parsePrizeText(prizeText);
        creditPrize(prize);
        // 大奖每中一次就记一个时刻，分享图横幅逐条列出
        if (isJackpot(prize)) {
            const label = prizeLabel(prize, prizeText);
            const at = Date.now();
            for (const m of [currentStats.jackpotAt, totalStats.totalJackpotAt]) (m[label] || (m[label] = [])).push(at);
            flashJackpot();
        }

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
        prizeStats: totalStats.totalPrizeStats, jackpotAt: totalStats.totalJackpotAt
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
        el['m-profit'].classList.toggle('pos', d.lotteryCount > 0 && profit > 0);

        setMetric(el['m-rate'], d.cost > 0 ? (profit / d.cost * 100).toFixed(1) : null, '%',
            d.cost > 0 && profit < 0, d.cost > 0 && profit > 0);

        updatePrizeList(d);
        updatePill();
    }

    function setMetric(node, value, unit, negative, positive) {
        node.innerHTML = '';
        if (value === null) { node.textContent = '—'; node.classList.remove('neg', 'pos'); return; }
        // toFixed 产生 ASCII '-'，与 fmtSigned 的 U+2212 混用会让两张卡的数字对不齐
        node.append(String(value).replace('-', '−'), Object.assign(document.createElement('small'), { textContent: unit }));
        node.classList.toggle('neg', !!negative);
        node.classList.toggle('pos', !!positive);
    }

    // 按简名聚合：同一奖品的不同文案（"魔力 1000" / "恭喜获得 1000 憨豆"）要并成一行，
    // 否则简名化之后会出现两行一模一样的标签。分享卡片用的是同一份聚合结果
    function groupPrizes(d) {
        const grouped = new Map();
        for (const [raw, count] of Object.entries(d.prizeStats)) {
            const p = parsePrizeText(raw);
            const label = prizeLabel(p, raw);
            const g = grouped.get(label) || { count: 0, raw: [], type: p.type, name: p.name, value: p.value, unit: p.unit };
            g.count += count;
            g.raw.push(raw);
            grouped.set(label, g);
        }
        return [...grouped].sort((a, b) => b[1].count - a[1].count);
    }

    const isJackpot = (g) => g.type === 'vip' || (g.type === 'beans' && g.value >= JACKPOT_MIN_BEANS);

    function updatePrizeList(d) {
        const list = el.detail;
        list.textContent = '';

        const entries = groupPrizes(d);
        if (!entries.length) {
            const empty = document.createElement('div');
            empty.style.cssText = 'text-align:center;color:var(--p-muted);font-size:11px;padding:8px';
            empty.textContent = '暂无奖品数据';
            list.appendChild(empty);
            return;
        }
        // 条长 = 该奖品次数 / 已抽总次数，读出来就是真实占比
        const total = Math.max(1, d.lotteryCount);
        for (const [label, g] of entries) {
            const { count, raw } = g;
            const row = document.createElement('div');
            row.className = isJackpot(g) ? 'hlt-pz hot' : 'hlt-pz';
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

    // 扫描线：读数窗底边那条黄铜进度，走满 = 下一次抽奖。
    // 时长就是本次真实的等待，所以看着它走完就知道还剩多久，不用去读 ETA 那行小字。
    // ponytail: 不开计时器，重启动画靠 reflow 一次 —— 少了 offsetWidth 那步动画不会重放
    function armTick(ms) {
        const t = el.tick;
        t.style.animation = 'none';
        void t.offsetWidth;
        t.style.animation = `hlt-sweep ${ms}ms linear`;
    }

    // 大奖只闪这一下。1400 与 CSS 里 hlt-flash 的时长一致，改一处要改两处
    function flashJackpot() {
        el.panel.classList.remove('jackpot-hit');
        void el.panel.offsetWidth;
        el.panel.classList.add('jackpot-hit');
        clearTimeout(flashJackpot.t);
        flashJackpot.t = setTimeout(() => el.panel.classList.remove('jackpot-hit'), 1400);
    }

    function updatePill() {
        const done = Math.max(0, currentStats.lotteryCount - roundStartCount);
        el['pill-progress'].textContent = !running ? '已停止'
            : stopMode === 'count' ? `${done}/${stopValue}` : `${done} 次`;
        el['dot-pill'].classList.toggle('on', running);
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
        // 最硬的约束：到点谁也别抽了，和模式、次数、余额都无关
        if (ctx.deadline && ctx.now >= ctx.deadline) return `已到设定的结束时间 ${fmtDeadline(ctx.deadline)}`;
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
        singleCost,
        deadline,
        now: Date.now()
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
        let reason = shouldStop(stopMode, stopValue, stopCheckContext());
        // 估算说该停了，先拿权威余额确认一遍 —— 漂移会让人提前收工或者多抽几次
        if (reason && drawsSinceCalibration > 0 && await calibrateBalance(true)) {
            if (!running) return;
            reason = shouldStop(stopMode, stopValue, stopCheckContext());
        }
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
            rateLimitStreak = 0;
            el.panel.classList.remove('has-error');
            dynamicInterval = readInterval();
            const prizeText = decodeUnicode(data.data?.prize_text || '未知奖品');
            addLog(`抽中 ${prizeText}`, 'success');
            recordDraw(prizeText);

            drawsSinceCalibration++;
            if (drawsSinceCalibration >= CALIBRATE_EVERY) {
                await calibrateBalance(true);
                await autoSweepMail();   // 攒了一批通知了，顺手清掉
            }
            return;
        }

        const msg = decodeUnicode(data.msg || '未知错误');
        if (/重复点击|请稍后|频繁/.test(msg)) {
            // 未实际扣豆，不计消耗；退避后重试。限流不算接口异常，单独计数
            rateLimitStreak++;
            if (rateLimitStreak >= MAX_RATE_LIMIT_RETRIES) {
                addLog(`连续 ${rateLimitStreak} 次被限流，已自动停止`, 'error');
                stopLottery();
                return;
            }
            if (rateLimitStreak >= 3) {
                dynamicInterval = Math.min(dynamicInterval * 1.5, MAX_INTERVAL_MS);
                addLog(`${msg}，间隔已调至 ${Math.round(dynamicInterval / 1000)} 秒`, 'warning');
                updateProgress();
            } else {
                addLog(`${msg}，稍后重试（${rateLimitStreak}/${MAX_RATE_LIMIT_RETRIES}）`, 'warning');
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
            const delay = waitDelay();
            armTick(delay);
            await new Promise(r => { lotteryTimer = setTimeout(r, delay); });
        }
    }

    // ±15% 双向抖动：固定 7.000s 一发的节奏在服务端日志里方差为零，一眼是机器，
    // 有快有慢才像人手点。
    // ponytail: 下限必须是 MIN_INTERVAL，不能是随手写的小数 —— 填 3 秒时 −15% 就是 2.55 秒，
    // 正好踩中服务端的重复点击判定，这个坑踩过一次了
    const nextDelay = () => Math.max(MIN_INTERVAL * 1000,
        Math.round(dynamicInterval * (1 + (Math.random() * 2 - 1) * JITTER_RATIO)));

    // 等待期间会跨过截止时间的话就提前醒来，免得面板挂着"运行中"空等一个间隔
    const waitDelay = () => {
        const d = nextDelay();
        return deadline ? Math.min(d, Math.max(0, deadline - Date.now())) : d;
    };

    // datetime-local 的 "YYYY-MM-DDTHH:mm" 按浏览器本地时区解析，精度到分钟；空值 = 不设
    const readDeadline = () => {
        const t = el.deadline.value ? new Date(el.deadline.value).getTime() : NaN;
        return isNaN(t) ? null : t;
    };

    const fmtDeadline = (t) => new Date(t).toLocaleString('zh-CN',
        { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

    // 下限 3 秒：再快会被服务端判成重复点击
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
        deadline = readDeadline();
        if (deadline !== null && deadline <= Date.now()) {
            return addLog('设定的结束时间已过，请改个时间或清空后再开始', 'warning');
        }
        dynamicInterval = readInterval();
        el.interval.value = dynamicInterval / 1000;   // 回写被 clamp 的值
        consecutiveErrors = 0;
        rateLimitStreak = 0;
        roundStartCount = currentStats.lotteryCount;
        running = true;

        el.panel.classList.add('is-running');
        el.panel.classList.remove('has-error');
        el.run.textContent = '停止抽奖';
        el.run.classList.add('is-stop');
        el.interval.disabled = el['stop-value'].disabled = el['stop-mode'].disabled = el.deadline.disabled = true;
        updateProgress();

        addLog(`开始抽奖，间隔 ${dynamicInterval / 1000} 秒，${stopMode === 'count' ? `本轮 ${stopValue} 次` : ruleText()}`
            + (deadline ? ` · ${fmtDeadline(deadline)} 截止` : ''), 'info');
        loop();
    }

    function stopLottery() {
        running = false;
        clearTimeout(lotteryTimer);
        lotteryTimer = null;

        el.panel.classList.remove('is-running');
        el.run.classList.remove('is-stop');
        el.interval.disabled = el['stop-value'].disabled = el['stop-mode'].disabled = el.deadline.disabled = false;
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

    // ---------- 战绩分享图 ----------
    // ponytail: 手搓 canvas，不引 html2canvas —— @grant none 下外链库随时可能被站点 CSP 挡，
    // 而且直接拍面板会把按钮、输入框、日志一起拍进去，拿去群里发不好看。
    function buildShareCanvas() {
        // 色值和 PANEL_CSS 的令牌一一对应 —— 发到群里的图和面板必须是同一套识别
        const dark = matchMedia('(prefers-color-scheme:dark)').matches;
        const C = dark
            ? { bg: '#211b17', card: '#15100d', fg: '#f2ebe1', muted: '#9d9086', line: '#382e28',
                up: '#5fb896', down: '#f0745c', accent: '#d9a441', track: '#31271f', barDim: '#6b6055' }
            : { bg: '#faf7f1', card: '#ddd4c4', fg: '#241c16', muted: '#625851', line: '#d9cfbe',
                up: '#2f7d5e', down: '#c4402c', accent: '#8a5d0c', track: '#c9bba5', barDim: '#9e9078' };

        // 大奖横幅就是强调色本身，不再另开一个金色系
        const gold = C.accent;
        const goldSoft = dark ? 'rgba(217,164,65,.16)' : 'rgba(138,93,12,.14)';

        const d = viewData();
        const all = groupPrizes(d);
        // 大奖单拎出来：中了才占版面，中几个显示几个，没中就当没这块
        const jackpots = all.filter(([, g]) => isJackpot(g));
        const rows = all.slice(0, 8);   // 再多一屏就塞不下了，反正长尾也没人看
        for (const j of jackpots) if (!rows.includes(j)) rows.push(j);   // 大奖次数少，别被长尾挤掉
        const W = 460, P = 22;

        const cv = document.createElement('canvas');
        const c = cv.getContext('2d');
        const F = (w, px) => `${w} ${px}px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif`;

        // 大奖每中一次就列一个时刻，一行排不下就折行 —— 行数要先量出来，图高才定得下
        const JACK_MAX = 12;   // 中到手软的话只列最近这些，不然横幅能顶穿整张图
        const jackTimeLines = jackpots.map(([label]) => {
            const list = d.jackpotAt && d.jackpotAt[label];
            if (!list || !list.length) return null;   // 2.5 之前中的大奖没记过时刻
            const shown = list.slice(-JACK_MAX).map(fmtWhen);
            if (list.length > JACK_MAX) shown[0] = '… ' + shown[0];
            c.font = F(400, 11);
            const maxW = W - P * 2 - 26;
            const lines = [];
            for (const t of shown) {
                const merged = lines.length ? lines[lines.length - 1] + '   ·   ' + t : '';
                if (lines.length && c.measureText(merged).width <= maxW) lines[lines.length - 1] = merged;
                else lines.push(t);
            }
            return lines;
        });
        const jackRowH = (lines) => 44 + ((lines || [0]).length - 1) * 15;
        const jackH = jackpots.length ? 12 + jackTimeLines.reduce((sum, l) => sum + jackRowH(l) + 6, 0) : 0;
        const H = 266 + jackH + (rows.length ? 30 + rows.length * 24 : 0);

        cv.width = W * 2; cv.height = H * 2;      // 固定 2x，换设备出图一致
        c.scale(2, 2);
        const text = (str, x, y, font, color, align) => {
            c.font = font; c.fillStyle = color; c.textAlign = align || 'left';
            c.fillText(str, x, y);
        };

        c.fillStyle = C.bg; c.fillRect(0, 0, W, H);

        let y = 34;
        text('HHCLUB 自动抽奖 · PLUS', P, y, F(600, 15), C.fg);
        text(new Date().toLocaleDateString('zh-CN'), W - P, y, F(400, 11), C.muted, 'right');
        y += 14;
        // 黄铜镶条：左端一小段实色 + 其余细线，比一条通长线更像仪表铭牌
        c.fillStyle = C.line; c.fillRect(P, y, W - P * 2, 1);
        c.fillStyle = C.accent; c.fillRect(P, y, 46, 2);

        // 主视觉给盈亏
        const profit = d.beansWon - d.cost;
        y += 30;
        text(viewMode === 'total' ? '总计战绩' : '本次战绩', W / 2, y, F(600, 12), C.muted, 'center');
        y += 52;
        text(d.lotteryCount ? fmtSigned(profit) : '—', W / 2, y, F(700, 46),
            profit >= 0 ? C.up : C.down, 'center');
        y += 24;
        text(d.cost > 0 ? `盈亏率 ${(profit / d.cost * 100).toFixed(1).replace('-', '−')}%` : '还没开抽',
            W / 2, y, F(500, 12), C.muted, 'center');

        // 大奖横幅：金底 + 中奖次数，紧跟在盈亏下面，一眼就能看见
        if (jackpots.length) {
            y += 18;
            jackpots.forEach(([label, g], i) => {
                // 780000 这种大数要千分位，label 里的是裸数字，横幅上重新拼一遍
                const nice = g.type === 'unknown' ? label : `${g.name} ${fmtQty(g.value)}${g.unit}`;
                const lines = jackTimeLines[i];
                const h = jackRowH(lines);
                c.fillStyle = goldSoft;
                c.beginPath(); c.roundRect(P, y, W - P * 2, h, 9); c.fill();
                text('🏆  ' + nice, P + 13, y + 20, F(700, 14), gold);
                text('×' + g.count, W - P - 13, y + 20, F(700, 14), gold, 'right');
                // 旧数据没记过时刻，那行就直说，别留一片空白让人以为掉字了
                (lines || ['中奖时间未记录']).forEach((line, k) =>
                    text(line, P + 13, y + 35 + k * 15, F(400, 11), lines ? gold : C.muted));
                y += h + 6;
            });
            y -= 6;
        }

        y += 22;
        c.fillStyle = C.card;
        c.beginPath(); c.roundRect(P, y, W - P * 2, 52, 10); c.fill();
        const cw = (W - P * 2) / 3;
        [['已抽', d.lotteryCount ? fmt(d.lotteryCount) + ' 次' : '—'],
         ['消耗憨豆', d.lotteryCount ? fmt(d.cost) : '—'],
         ['获得憨豆', d.lotteryCount ? fmt(d.beansWon) : '—']].forEach(([label, value], i) => {
            const x = P + cw * i + cw / 2;
            text(label, x, y + 20, F(400, 11), C.muted, 'center');
            text(value, x, y + 40, F(600, 15), C.fg, 'center');
        });
        y += 52;

        if (rows.length) {
            y += 22;
            text('奖品分布', P, y, F(600, 12), C.fg);
            y += 8;
            const total = Math.max(1, d.lotteryCount);
            const barX = P + 190, barW = W - P - 46 - barX;
            for (const [label, g] of rows) {
                const count = g.count;
                const ratio = count / total;
                const hot = isJackpot(g);   // 分布里也跟着变金色，和上面的横幅对得上
                c.font = F(hot ? 700 : 400, 12);
                let name = label;
                while (c.measureText(name).width > 140 && name.length > 1) name = name.slice(0, -1);
                text(name === label ? name : name + '…', P, y + 16, F(hot ? 700 : 400, 12), hot ? gold : C.fg);
                text(String(count), P + 180, y + 16, F(400, 12), hot ? gold : C.muted, 'right');
                c.fillStyle = C.track;
                c.beginPath(); c.roundRect(barX, y + 8, barW, 6, 3); c.fill();
                // 普通奖品用中性灰，黄铜只留给大奖 —— 和面板里 .hlt-pz 的规则一致。
                // 这里用 barDim 而不是 muted：面板那条靠 opacity:.55 压住，canvas 没有 opacity，
                // 直接拿 muted 画出来会比大奖那条还重，主次就反了
                c.fillStyle = hot ? gold : C.barDim;
                // 至少 3px：千分之几的奖品也要看得见一条，不然那行像是没中过
                c.beginPath(); c.roundRect(barX, y + 8, Math.max(3, barW * ratio), 6, 3); c.fill();
                text((ratio * 100).toFixed(2) + '%', W - P, y + 16, F(400, 11), hot ? gold : C.muted, 'right');
                y += 24;
            }
        }

        y += 26;
        text('greasyfork 搜「HHCLUB 自动抽奖 · PLUS」', W / 2, y, F(400, 10), C.muted, 'center');
        return cv;
    }

    function shareCard() {
        buildShareCanvas().toBlob((blob) => {
            const url = URL.createObjectURL(blob);
            const mask = document.createElement('div');
            mask.id = 'hlt-share-mask';
            const close = () => { URL.revokeObjectURL(url); mask.remove(); };

            const img = new Image();
            img.src = url;
            const btns = document.createElement('div');
            btns.className = 'btns';
            const add = (label, primary, fn) => {
                const b = document.createElement('button');
                b.textContent = label;
                if (primary) b.className = 'k';
                b.addEventListener('click', fn);
                btns.appendChild(b);
            };

            // 群里炫耀的主路径是粘贴，能复制就优先给复制
            if (navigator.clipboard?.write && window.ClipboardItem) {
                add('复制图片', true, async (e) => {
                    try {
                        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                        e.currentTarget.textContent = '已复制 ✓';
                    } catch (_) {
                        e.currentTarget.textContent = '复制失败，请保存';
                    }
                });
            }
            add('保存图片', false, () => {
                const a = document.createElement('a');
                a.href = url;
                a.download = `hhclub-lottery-${new Date().toISOString().slice(0, 10)}.png`;
                a.click();
            });
            add('关闭', false, close);

            const tip = document.createElement('div');
            tip.className = 'tip';
            tip.textContent = '手机长按图片即可保存或直接分享';

            mask.append(img, btns, tip);
            mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
            document.body.appendChild(mask);
            addLog(`已生成${viewMode === 'total' ? '总计' : '本次'}战绩图`, 'success');
        }, 'image/png');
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
        return withDefaults(t);   // 补齐旧版本缺的字段，否则 undefined + n = NaN
    }

    // ponytail: 逐字段相加。抽奖记录没有 id，去重做不了 —— 同一份文件导入两次就是翻倍，
    // 所以确认框里把"合并后共 N 次"摆出来，让用户自己看得出重复
    function mergeTotals(a, b) {
        const out = { ...a };
        for (const k of Object.keys(DEFAULT_TOTAL)) {
            if (k !== 'totalPrizeStats' && k !== 'totalJackpotAt') out[k] = (a[k] || 0) + (b[k] || 0);
        }
        out.totalPrizeStats = { ...a.totalPrizeStats };
        for (const [name, n] of Object.entries(b.totalPrizeStats || {})) {
            out.totalPrizeStats[name] = (out.totalPrizeStats[name] || 0) + n;
        }
        // 时刻表拼起来排序；同一毫秒不可能中两次，撞上就是同一份文件导入了两遍，去重
        out.totalJackpotAt = normJackpotAt(a.totalJackpotAt);
        for (const [label, list] of Object.entries(b.totalJackpotAt || {})) {
            out.totalJackpotAt[label] =
                [...new Set([...(out.totalJackpotAt[label] || []), ...toTimes(list)])].sort((x, y) => x - y);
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

    // ---------- 站内信清理 ----------
    // 每抽一次站点就发一封「幸运大转盘」通知，挂几百抽收件箱就废了。
    // 删信不可逆，所以全程只按主题白名单匹配，别的信一封不碰。
    function parseMailboxPage(doc) {
        return [...doc.querySelectorAll('input[name="messages[]"]')]
            .map(box => ({
                id: box.value,
                // 站点用 div.grid 布局，旧版 NexusPHP 是 tr，都兜住
                subject: (box.closest('div.grid, tr')?.querySelector('a[href*="viewmessage"]')?.textContent || '').trim()
            }))
            .filter(m => m.id);
    }

    const isLotteryMail = (m) => m.subject.includes(MAIL_KEYWORD);

    // 翻页下拉框每页一个 <option>，直接就是总页数。比「数这页有几封」可靠 ——
    // 每页几封是用户自己设的，靠「不满一页就是最后一页」会漏掉后面全部
    const readPageCount = (doc) => doc.querySelector('select[onchange*="switchPage"]')?.options.length || 0;

    async function fetchMailboxPage(page) {
        const res = await fetch(`${MAILBOX_PAGE}?action=viewmailbox&box=1&page=${page}`, {
            credentials: 'same-origin', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (!res.ok) throw new Error(`收件箱第 ${page + 1} 页读取失败（${res.status}）`);
        const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
        return { items: parseMailboxPage(doc), pageCount: readPageCount(doc) };
    }

    // 全量扫描。先把 id 收齐再一次性删，就不用管删除过程中的翻页错位
    async function scanMailbox() {
        const all = [];
        const seen = new Set();
        let totalPages = MAIL_MAX_PAGES;
        let pageSize = 0;
        let hasPageCount = false;

        for (let page = 0; page < Math.min(totalPages, MAIL_MAX_PAGES); page++) {
            const { items, pageCount } = await fetchMailboxPage(page);
            if (page === 0) {
                hasPageCount = pageCount > 0;
                if (hasPageCount) totalPages = pageCount;
                pageSize = items.length;
            }
            if (!items.length) break;
            // 站点要是不认 page 参数、每页都返回同一批，及时收手
            if (items.every(m => seen.has(m.id))) break;
            for (const m of items) {
                if (seen.has(m.id)) continue;
                seen.add(m.id);
                all.push(m);
            }
            if (!hasPageCount && items.length < pageSize) break;
        }
        return all;
    }

    async function deleteMail(ids) {
        for (let at = 0; at < ids.length; at += MAIL_DELETE_CHUNK) {
            const body = new URLSearchParams();
            body.append('action', 'moveordel');
            for (const id of ids.slice(at, at + MAIL_DELETE_CHUNK)) body.append('messages[]', id);
            body.append('delete', '删除');

            const res = await fetch(MAILBOX_PAGE, {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            });
            if (!res.ok) throw new Error(`删除失败（${res.status}）`);
        }
        return ids.length;
    }

    // 挂机顺手清：新信排在最前，只看第一页就够。但一页可能只有 10 封，
    // 而两次校准之间会攒 25 封，所以要清到第一页干净为止，否则永远追不上
    async function sweepFirstPage() {
        let removed = 0;
        for (let round = 0; round < MAIL_SWEEP_ROUNDS; round++) {
            const { items } = await fetchMailboxPage(0);
            const ids = items.filter(isLotteryMail).map(m => m.id);
            if (!ids.length) break;
            removed += await deleteMail(ids);
        }
        return removed;
    }

    async function autoSweepMail() {
        if (!mailAuto || cleaningMail) return;
        cleaningMail = true;
        try {
            const removed = await sweepFirstPage();
            if (!removed) return;
            mailCleaned += removed;
            addLog(`已清掉 ${fmt(removed)} 封抽奖通知（本次累计 ${fmt(mailCleaned)} 封）`, 'info');
        } catch (error) {
            // 清信失败不该把抽奖带停，记一行接着抽
            addLog(`站内信清理失败：${error.message}`, 'warning');
        } finally {
            cleaningMail = false;
        }
    }

    // 手动清空：删信不可逆，所以先整个收件箱扫一遍，把「删几封 / 留几封」摆出来再动手
    async function purgeMailbox() {
        if (cleaningMail) return addLog('站内信清理正在进行中', 'warning');
        cleaningMail = true;
        const btn = el['mail-purge'];
        btn.disabled = true;
        btn.textContent = '扫描中…';
        try {
            const all = await scanMailbox();
            const targets = all.filter(isLotteryMail);
            const keep = all.length - targets.length;
            if (!targets.length) {
                addLog(`收件箱共 ${fmt(all.length)} 封，没有抽奖通知`, 'info');
                return;
            }
            // 抽样把要删的主题摆给用户看 —— 匹配错了这里就能看出来
            const sample = targets.slice(0, 3).map(m => m.subject || '(无主题)').join('\n  ');
            if (!confirm(
                `收件箱共 ${fmt(all.length)} 封。\n\n` +
                `将删除标题含「${MAIL_KEYWORD}」的 ${fmt(targets.length)} 封，保留其余 ${fmt(keep)} 封。\n\n` +
                `例如：\n  ${sample}${targets.length > 3 ? '\n  …' : ''}\n\n此操作不可撤销，确定继续？`)) return;

            btn.textContent = '删除中…';
            mailCleaned += await deleteMail(targets.map(m => m.id));
            addLog(`已删除 ${fmt(targets.length)} 封抽奖通知，保留 ${fmt(keep)} 封`, 'success');
        } catch (error) {
            addLog(`站内信清理失败：${error.message}`, 'error');
        } finally {
            cleaningMail = false;
            btn.disabled = false;
            btn.textContent = '立即清空';
        }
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
            saveLayout();
        });
        el['stop-mode'].addEventListener('change', () => {
            el['stop-value'].value = STOP_DEFAULTS[el['stop-mode'].value]();
            applyStopMode();
            saveLayout();
        });
        el['stop-value'].addEventListener('change', () => { applyStopMode(); saveLayout(); });
        el.deadline.addEventListener('change', saveLayout);
        el.balance.addEventListener('click', () => calibrateBalance(false));
        el['mail-auto'].addEventListener('change', () => {
            mailAuto = el['mail-auto'].checked;
            saveLayout();
            addLog(mailAuto ? `挂机时将自动清理标题含「${MAIL_KEYWORD}」的站内信` : '已关闭站内信自动清理', 'info');
            if (mailAuto) autoSweepMail();   // 勾上就先清一次，别等到下次校准
        });
        el['mail-purge'].addEventListener('click', purgeMailbox);
        el.share.addEventListener('click', shareCard);
        el.seg.addEventListener('click', (e) => {
            const btn = e.target.closest('button');
            if (!btn) return;
            viewMode = btn.dataset.mode;
            el.seg.querySelectorAll('button').forEach(b => b.classList.toggle('is-on', b === btn));
            updateDisplay();
        });
        el['vip-on'].addEventListener('change', () => {
            setHasVip(el['vip-on'].checked);
            addLog(hasVip ? `已标记账号为 VIP：中到 VIP 折算 ${fmt(vipBonus())} 憨豆`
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
        applyStopMode();   // 把恢复出来的停止条件同步进全局
        vipSwapBeans = parseVipSwapBeans(document);   // 页面刚加载，规则文字就在眼前
        updateBalanceDisplay();
        updateDisplay();
        updateProgress();
        setInterval(() => { if (!running) updateBalanceDisplay(); }, 10000);

        addLog('v2.2.1 已就绪', 'success');

        // 等级查得到就以站点为准，查不到（改版/断网）保留手动标记
        detectVipOrAbove().then(v => {
            if (v === null || v === hasVip) return;
            setHasVip(v);
            addLog(v ? `已从站点读到账号为 VIP 或以上，中到 VIP 将折算 ${fmt(vipBonus())} 憨豆`
                : '已从站点读到账号不是 VIP，中到 VIP 按天数记账', 'info');
        });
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
        eq(parsePrizeText('改名卡 1张').type, 'rename', '改名卡能认出来');
        // 折算额读站点规则，读不到才兜底；与天数无关
        eq(vipBonus() > 0, true, 'VIP 折算额恒为正');
        const vipDoc = (html) => new DOMParser().parseFromString(html, 'text/html');
        eq(parseVipSwapBeans(vipDoc('<p>当中奖 [VIP] 时，如果用户已经是 VIP 或以上等级，奖励憨豆： 1,234,567</p>')), 1234567, '读站点折算额（带千分位）');
        eq(parseVipSwapBeans(vipDoc('<p>没有这段规则</p>')), 0, '读不到返回 0 走兜底');
        // 接口回转义中文时要先解码，否则同一个奖品在统计里裂成两行
        eq(decodeUnicode('\\u61a8\\u8c46 500'), '憨豆 500', 'unicode 转义解码');
        eq(decodeUnicode('憨豆 500'), '憨豆 500', '正常文本原样返回');
        // 本地日期，不能用 toISOString（UTC 在东八区会差一天）
        eq(localISO(new Date(2026, 0, 3)), '2026-01-03', '本地日期补零');
        eq(localISO(new Date(2026, 11, 31, 23, 30)), '2026-12-31', '深夜不跨日');
        eq(fmtWhen(new Date(2026, 7, 21, 9, 5).getTime()), '08-21 09:05', '大奖时刻补零到分钟');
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
        // 浅拷贝坑：往一份统计里写奖品，不能影响下一次 load 出来的那份
        loadStatsData().totalPrizeStats['污染测试'] = 1;
        eq(loadStatsData().totalPrizeStats['污染测试'], undefined, '统计 map 每次都是新对象');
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
        const mj = mergeTotals(withDefaults({ totalJackpotAt: { 'VIP 7天': [300, 100] } }),
                               withDefaults({ totalJackpotAt: { 'VIP 7天': [300, 500], '憨豆 780000': [200] } }));
        eq(mj.totalJackpotAt['VIP 7天'].join(','), '100,300,500', '大奖时刻合并去重后升序');
        eq(mj.totalJackpotAt['憨豆 780000'].join(','), '200', '只在一边的大奖时刻带入');
        eq(toTimes('坏数据').length, 0, '时刻表形状不对就当没有');
        eq(toTimes(1700000000000).join(','), '1700000000000', '单个时刻按一次中奖读');
        eq(prizeLabel(parsePrizeText('恭喜获得 780000 憨豆'), '恭喜获得 780000 憨豆'), '憨豆 780000', '大奖时刻与分布用同一 key');

        // 奖品聚合：分享卡片和详细列表共用，同奖品的不同文案必须并成一行
        const gp = groupPrizes({ lotteryCount: 4, prizeStats: { '恭喜获得 500 憨豆': 2, '憨豆 500': 1, '谢谢参与': 1 } });
        eq(gp.length, 2, '同一奖品的两种文案合并');
        eq(gp[0][1].count, 3, '合并后次数相加且排在最前');
        // 大奖判定：VIP 和大额憨豆要拎出来，普通小奖不能误判成大奖
        const jp = groupPrizes({ prizeStats: { 'VIP 7 Day(s)': 1, '780000 憨豆': 2, '恭喜获得 500 憨豆': 9, '谢谢参与': 3 } });
        eq(jp.filter(([, g]) => isJackpot(g)).map(([l]) => l).sort().join('|'), 'VIP 7天|憨豆 780000', '只命中 VIP 与大额憨豆');

        // 停止条件
        const ctx = (o) => ({ done: 0, balance: 100000, singleCost: 2000, deadline: null, now: Date.now(), ...o });
        eq(shouldStop('count', 10, ctx({ done: 9 })), null, 'count 未达标继续');
        eq(!!shouldStop('count', 10, ctx({ done: 10 })), true, 'count 达标即停');
        eq(shouldStop('balance', 2000, ctx({ balance: 2000 })), null, '余额刚好够抽一次');
        eq(!!shouldStop('balance', 2000, ctx({ balance: 1999 })), true, '余额不足即停');
        eq(shouldStop('balance', 50000, ctx({ balance: 50000 })), null, '留底阈值未触及');
        eq(!!shouldStop('balance', 50000, ctx({ balance: 49999 })), true, '跌破留底阈值即停');
        // 硬约束：余额不够单次消耗，次数模式也得停，否则会去发必然失败的请求
        eq(!!shouldStop('count', 999, ctx({ balance: 1500 })), true, '次数模式受余额兜底');
        eq(shouldStop('count', 999, ctx({ balance: 2000 })), null, '刚好够抽就继续');
        // 截止时间压过一切：次数没抽完、余额也够，到点照样停
        eq(shouldStop('count', 10, ctx({ deadline: Date.now() + 60000 })), null, '没到截止时间继续');
        eq(!!shouldStop('count', 10, ctx({ deadline: Date.now() - 1 })), true, '过了截止时间即停');
        eq(!!shouldStop('balance', 2000, ctx({ deadline: Date.now() })), true, '余额模式同样受截止时间约束');

        const savedDl = el.deadline.value;
        el.deadline.value = '2099-01-02T03:04';
        const dl = new Date(readDeadline());
        eq(dl.getFullYear() === 2099 && dl.getHours() === 3 && dl.getMinutes() === 4, true, '按本地时区解析到分钟');
        el.deadline.value = '';
        eq(readDeadline(), null, '留空表示不设截止');
        el.deadline.value = savedDl;

        // 站内信：删信不可逆，白名单必须只命中抽奖通知
        const html = (s) => new DOMParser().parseFromString(s, 'text/html');
        const box = html(`
            <div class="grid"><input type="checkbox" name="messages[]" value="101">
                <a href="messages.php?action=viewmessage&id=101">幸运大转盘中奖通知</a></div>
            <div class="grid"><input type="checkbox" name="messages[]" value="102">
                <a href="messages.php?action=viewmessage&id=102">您发布的种子被删除</a></div>
            <div class="grid"><input type="checkbox" name="messages[]" value="103">
                <a href="messages.php?action=viewmessage&id=103">您的憨豆 改变了</a></div>
            <table><tr><td><input type="checkbox" name="messages[]" value="104"></td>
                <td><a href="messages.php?action=viewmessage&id=104">幸运大转盘</a></td></tr></table>
            <select onchange="switchPage(this)"><option>1</option><option>2</option><option>3</option></select>`);
        eq(parseMailboxPage(box).length, 4, '四封信都解析到（div.grid 与 tr 两种布局）');
        eq(parseMailboxPage(box).filter(isLotteryMail).map(m => m.id), ['101', '104'], '只命中抽奖通知');
        eq(parseMailboxPage(box).filter(isLotteryMail).length, 2, '种子被删除 / 憨豆改变 不能误删');
        eq(readPageCount(box), 3, '页数取翻页下拉框的 option 数');
        eq(readPageCount(html('<p>只有一页时站点不渲染下拉框</p>')), 0, '读不到页数返回 0，交给长度兜底');

        // 抖动是双向的，但无论往哪边抖都不能跌破服务端判重复点击的下限
        const savedDyn = dynamicInterval;
        dynamicInterval = 7000;
        let sawSlower = false, sawFaster = false;
        for (let i = 0; i < 200; i++) {
            const d = nextDelay();
            eq(d >= 7000 * (1 - JITTER_RATIO) - 1 && d <= 7000 * (1 + JITTER_RATIO) + 1, true, `抖动落在 ±15% 内（${d}）`);
            if (d > 7000) sawSlower = true;
            if (d < 7000) sawFaster = true;
        }
        eq(sawSlower && sawFaster, true, '两个方向都抖得到');
        // 间隔填到下限时，−15% 那半边必须被 MIN_INTERVAL 顶住
        dynamicInterval = MIN_INTERVAL * 1000;
        for (let i = 0; i < 200; i++) eq(nextDelay() >= MIN_INTERVAL * 1000, true, '抖动不跌破 3 秒下限');
        dynamicInterval = savedDyn;

        // 间隔下限：低于 MIN_INTERVAL 秒会被服务端判重复点击，输入多小都得抬回来
        const savedIv = el.interval.value;
        el.interval.value = '1';
        eq(readInterval(), MIN_INTERVAL * 1000, '低于下限的间隔抬回 3 秒');
        el.interval.value = '';
        eq(readInterval(), 7000, '空值回落到 7 秒');
        el.interval.value = '10';
        eq(readInterval(), 10000, '正常值原样使用');
        el.interval.value = savedIv;

        console.log('✅ __hltSelfTest 全部通过');
        return true;
    };

    init();
})();
