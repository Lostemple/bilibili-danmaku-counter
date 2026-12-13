// ==UserScript==
// @name         B站恢复已装填弹幕显示（支持 pakku 合并统计）
// @namespace    https://github.com/Lostemple/bilibili-danmaku-counter
// @version      1.0.0
// @description  精准显示B站当前分P实时弹幕池总数（无需强制展开弹幕列表，不受6分钟分片懒加载截断影响），原生支持 pakku 合并前后弹幕数联动显示
// @author       Loel
// @homepageURL  https://github.com/Lostemple/bilibili-danmaku-counter
// @supportURL   https://github.com/Lostemple/bilibili-danmaku-counter/issues
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/festival/*
// @connect      api.bilibili.com
// @icon         https://www.bilibili.com/favicon.ico
// @license      MIT
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    // 显示模式：
    // 'merged_and_raw' : 已装填 1248 / 3000 条弹幕（有 pakku 时同时显示合并后与原始池总数）
    // 'merged_only'    : 已装填 1248 条弹幕（优先显示 pakku 合并后总数，无 pakku 时显示原始池总数）
    // 'raw_only'       : 已装填 3000 条弹幕（始终仅显示当前分P原始实时弹幕池总数）
    const DISPLAY_MODES = [
        { key: 'merged_and_raw', label: '合并后 / 原始总数 (例: 1248 / 3000)' },
        { key: 'merged_only', label: '仅显示 pakku 合并后总数 (例: 1248)' },
        { key: 'raw_only', label: '仅显示原始弹幕池总数 (例: 3000)' }
    ];

    let displayMode = GM_getValue('displayMode', 'merged_and_raw');
    if (!DISPLAY_MODES.some(m => m.key === displayMode)) {
        displayMode = 'merged_and_raw';
    }

    // 按 cid 缓存统计结果，彻底避免 SPA 切P / pakku 异步消息先后到达时的竞态覆盖
    const statsByCid = new Map();
    let currentCid = null;
    let currentAid = null;
    let seenCidCount = 0;
    let pendingPakkuCid = null;
    let menuIds = [];

    function getOrCreateStats(cid) {
        const key = String(cid);
        if (!statsByCid.has(key)) {
            statsByCid.set(key, {
                cid: key,
                closed: false,          // 弹幕是否已关闭
                viewRawCount: null,     // 来自 /x/v2/dm/web/view Protobuf 的当前分P弹幕池总数
                totalSegments: null,    // 6分钟分片总数
                pakkuRawCount: null,    // 来自 pakku worker 合并前全分片精确总和
                pakkuPeersCount: null,  // 来自 pakku_got_danmaku 聚类还原数
                pakkuMergedCount: null, // 来自 pakku 合并/过滤后的全分片实际总数
                fetchingView: false
            });
        }
        return statsByCid.get(key);
    }

    // ==================== 1. 油猴菜单管理（实时切换无需刷新页面） ====================
    function refreshMenus() {
        if (typeof GM_unregisterMenuCommand === 'function') {
            for (const id of menuIds) {
                try { GM_unregisterMenuCommand(id); } catch (_) {}
            }
        }
        menuIds = [];

        if (typeof GM_registerMenuCommand === 'function') {
            for (const mode of DISPLAY_MODES) {
                const active = displayMode === mode.key;
                const id = GM_registerMenuCommand(
                    `${active ? '●' : '○'} 显示格式：${mode.label}`,
                    () => setDisplayMode(mode.key)
                );
                if (id !== undefined) menuIds.push(id);
            }
        }
    }

    function setDisplayMode(nextMode) {
        displayMode = nextMode;
        GM_setValue('displayMode', displayMode);
        refreshMenus();
        render();
    }

    function cycleDisplayMode() {
        const idx = DISPLAY_MODES.findIndex(m => m.key === displayMode);
        const next = DISPLAY_MODES[(idx + 1) % DISPLAY_MODES.length];
        setDisplayMode(next.key);
    }

    refreshMenus();

    // ==================== 2. Pakku 双通道无侵入联动 ====================
    // 通道 A：pakku 官方 HTML5 postMessage OpenAPI（零配置自动生效，无需开启“我是高级用户”）
    win.addEventListener('message', (e) => {
        const data = e?.data;
        if (!data || typeof data !== 'object') return;

        if (data.type === 'pakku_event_danmaku_loaded') {
            const loadedCid = data.cid ? String(data.cid) : currentCid;
            if (loadedCid) {
                pendingPakkuCid = loadedCid;
            }
            win.postMessage({ type: 'pakku_get_danmaku' }, '*');
        } else if (data.type === 'pakku_got_danmaku' && Array.isArray(data.resp)) {
            const targetCid = pendingPakkuCid || currentCid;
            if (!targetCid) return;

            const list = data.resp;
            let peersSum = 0;
            for (let i = 0; i < list.length; i++) {
                const item = list[i];
                if (Array.isArray(item?.peers) && item.peers.length > 0) {
                    peersSum += item.peers.length;
                } else if (Array.isArray(item?.pakku?.peers) && item.pakku.peers.length > 0) {
                    peersSum += item.pakku.peers.length;
                } else if (typeof item?.mark_count === 'number' && item.mark_count > 0) {
                    peersSum += item.mark_count;
                } else {
                    peersSum += 1;
                }
            }

            const st = getOrCreateStats(targetCid);
            st.pakkuMergedCount = list.length;
            st.pakkuPeersCount = peersSum;

            if (targetCid === currentCid) {
                render();
            }
        }
    });

    // 通道 B：pakku v2026+ External Userscript (<script type="text/x-pakku-userscript">)
    // 若用户在 pakku 中开启了高级用户脚本支持，可直接精确统计黑名单剔除+合并前的原始分片总和
    function injectPakkuUserscriptTag() {
        const root = win.document?.documentElement;
        if (!root || win.document.getElementById('bili-dm-counter-pakku-hook')) return false;

        const scriptElem = win.document.createElement('script');
        scriptElem.id = 'bili-dm-counter-pakku-hook';
        scriptElem.type = 'text/x-pakku-userscript';
        scriptElem.textContent = `
            (function() {
                const rawBySeg = new Map();
                const mergedBySeg = new Map();
                let oid = '';
                if (typeof tweak_before_pakku === 'function') {
                    tweak_before_pakku((chunk, env) => {
                        if (env && env.ingress) {
                            oid = String(env.ingress.oid || env.ingress.cid || oid || '');
                        }
                        const seg = (env && env.segidx !== undefined) ? env.segidx : rawBySeg.size;
                        if (chunk && Array.isArray(chunk.objs)) {
                            rawBySeg.set(seg, chunk.objs.length);
                        }
                    }, -100);
                }
                if (typeof tweak_after_pakku === 'function') {
                    tweak_after_pakku((chunk, env) => {
                        const seg = (env && env.segidx !== undefined) ? env.segidx : mergedBySeg.size;
                        if (chunk && Array.isArray(chunk.objs)) {
                            mergedBySeg.set(seg, chunk.objs.length);
                        }
                    }, 100);
                }
                if (typeof on_pakku_welldone === 'function' && typeof emit_dom_event === 'function') {
                    on_pakku_welldone(() => {
                        let rawTotal = 0;
                        let mergedTotal = 0;
                        rawBySeg.forEach(v => { rawTotal += v; });
                        mergedBySeg.forEach(v => { mergedTotal += v; });
                        emit_dom_event('bili-dm-counter-pakku-stats', JSON.stringify({
                            cid: oid,
                            rawCount: rawTotal,
                            mergedCount: mergedTotal,
                            segments: mergedBySeg.size
                        }));
                    });
                }
            })();
        `;
        root.appendChild(scriptElem);
        return true;
    }

    if (!injectPakkuUserscriptTag()) {
        const docObs = new MutationObserver(() => {
            if (injectPakkuUserscriptTag()) docObs.disconnect();
        });
        docObs.observe(win.document, { childList: true });
    }

    win.addEventListener('bili-dm-counter-pakku-stats', (e) => {
        let detail = e?.detail;
        if (typeof detail === 'string') {
            try { detail = JSON.parse(detail); } catch (_) { detail = null; }
        }
        if (!detail || typeof detail !== 'object') return;
        const targetCid = detail.cid || pendingPakkuCid || currentCid;
        if (!targetCid) return;

        const st = getOrCreateStats(targetCid);
        if (typeof detail.rawCount === 'number' && detail.rawCount >= 0) {
            st.pakkuRawCount = detail.rawCount;
        }
        if (typeof detail.mergedCount === 'number' && detail.mergedCount >= 0) {
            st.pakkuMergedCount = detail.mergedCount;
        }
        if (typeof detail.segments === 'number' && detail.segments > 0 && !st.totalSegments) {
            st.totalSegments = detail.segments;
        }
        if (String(targetCid) === currentCid) {
            render();
        }
    });

    // ==================== 3. 轻量原生 Protobuf 解析 (/x/v2/dm/web/view) ====================
    function readVarint(buf, offset) {
        let raw = 0n;
        let shift = 0n;
        let pos = offset;
        while (pos < buf.length) {
            const b = buf[pos++];
            raw |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0) {
                return {
                    raw,
                    unsigned: Number(raw),
                    signed: Number(BigInt.asIntN(64, raw)),
                    next: pos
                };
            }
            shift += 7n;
            if (shift > 70n) throw new Error('Varint overflow');
        }
        throw new Error('Unexpected EOF');
    }

    function decodeDmSegConfig(buf) {
        let pos = 0;
        let pageSize = null;
        let total = null;
        while (pos < buf.length) {
            const tag = readVarint(buf, pos);
            pos = tag.next;
            const fieldNo = Number(tag.raw >> 3n);
            const wireType = Number(tag.raw & 7n);
            if (wireType === 0) {
                const v = readVarint(buf, pos);
                pos = v.next;
                if (fieldNo === 1) pageSize = v.signed;
                else if (fieldNo === 2) total = v.signed;
            } else if (wireType === 1) {
                pos += 8;
            } else if (wireType === 2) {
                const len = readVarint(buf, pos);
                pos = len.next + len.unsigned;
            } else if (wireType === 5) {
                pos += 4;
            } else {
                break;
            }
        }
        return { pageSize, total };
    }

    function decodeDmWebViewReply(arrayBuffer) {
        const buf = new Uint8Array(arrayBuffer);
        if (!buf.length) return null;
        // JSON 错误响应首字节为 '{' (0x7b, wireType = 3, proto3 不会出现)
        if (buf[0] === 0x7b) return null;

        let pos = 0;
        let state = 0;
        let count = 0;
        let totalSegments = null;

        while (pos < buf.length) {
            const tag = readVarint(buf, pos);
            pos = tag.next;
            const fieldNo = Number(tag.raw >> 3n);
            const wireType = Number(tag.raw & 7n);

            if (wireType === 0) {
                const v = readVarint(buf, pos);
                pos = v.next;
                if (fieldNo === 1) state = v.signed;
                else if (fieldNo === 8) count = v.signed;
            } else if (wireType === 1) {
                pos += 8;
            } else if (wireType === 2) {
                const len = readVarint(buf, pos);
                pos = len.next;
                const end = pos + len.unsigned;
                if (end > buf.length) break;
                if (fieldNo === 4) {
                    const seg = decodeDmSegConfig(buf.subarray(pos, end));
                    if (seg.total !== null) totalSegments = seg.total;
                }
                pos = end;
            } else if (wireType === 5) {
                pos += 4;
            } else {
                return null;
            }
        }

        return {
            closed: state === 1,
            count: Math.max(0, count),
            totalSegments
        };
    }

    function gmRequest(options) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: options.method || 'GET',
                url: options.url,
                responseType: options.responseType || 'text',
                headers: {
                    Referer: win.location.href
                },
                onload: (res) => resolve(res),
                onerror: (err) => reject(err),
                ontimeout: () => reject(new Error('timeout'))
            });
        });
    }

    async function fetchXmlFallbackCount(cid) {
        try {
            const res = await gmRequest({
                url: `https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`,
                responseType: 'text'
            });
            if (res.status === 200 && res.responseText) {
                const matches = res.responseText.match(/<d\s+p="/g);
                return matches ? matches.length : 0;
            }
        } catch (_) {}
        return null;
    }

    async function fetchServerDanmakuMeta(cid, aid) {
        const st = getOrCreateStats(cid);
        if (st.fetchingView || st.viewRawCount !== null) return;
        st.fetchingView = true;

        try {
            const pidQuery = aid ? `&pid=${encodeURIComponent(aid)}` : '';
            const res = await gmRequest({
                url: `https://api.bilibili.com/x/v2/dm/web/view?type=1&oid=${encodeURIComponent(cid)}${pidQuery}`,
                responseType: 'arraybuffer'
            });

            let parsed = null;
            if (res.status === 200 && res.response) {
                parsed = decodeDmWebViewReply(res.response);
            }

            if (parsed) {
                st.closed = parsed.closed;
                st.viewRawCount = parsed.count;
                if (parsed.totalSegments !== null) {
                    st.totalSegments = parsed.totalSegments;
                }
            } else {
                const xmlCount = await fetchXmlFallbackCount(cid);
                if (xmlCount !== null) {
                    st.viewRawCount = xmlCount;
                }
            }
        } catch (_) {
            const xmlCount = await fetchXmlFallbackCount(cid);
            if (xmlCount !== null) {
                st.viewRawCount = xmlCount;
            }
        } finally {
            st.fetchingView = false;
            if (String(cid) === currentCid) {
                render();
            }
        }
    }

    // ==================== 4. 精准获取当前播放实例的 CID / AID ====================
    function getLivePlayerInfo() {
        // 优先级 1：直接从 bpx-player 实时实例读取（支持切P、无刷新点推荐视频、稍后再看、番剧）
        try {
            const manifest = win.player?.getManifest?.();
            if (manifest && manifest.cid) {
                return {
                    cid: String(manifest.cid),
                    aid: manifest.aid ? String(manifest.aid) : null
                };
            }
        } catch (_) {}

        // 优先级 2：播放器分P激活菜单节点上的 data-cid
        const activeNode = win.document?.querySelector(
            '.bpx-player-ctrl-eplist-multi-menu-item.bpx-state-multi-active-item[data-cid], ' +
            '.bpx-player-ctrl-eplist-menu-item.bpx-state-active[data-cid]'
        );
        if (activeNode) {
            const domCid = activeNode.getAttribute('data-cid');
            if (domCid) return { cid: String(domCid), aid: null };
        }

        // 优先级 3：校验 URL 与 __INITIAL_STATE__ 一致性后再回退读取（避免 SPA 跳转后读到旧视频 CID）
        const state = win.__INITIAL_STATE__;
        if (state?.videoData) {
            const pathMatch = win.location.pathname.match(/\/(BV[0-9A-Za-z]+|av\d+)/i);
            const urlId = pathMatch ? pathMatch[1] : null;
            const stateBvid = state.videoData.bvid;
            const stateAid = state.videoData.aid ? `av${state.videoData.aid}` : null;

            if (!urlId || urlId === stateBvid || urlId.toLowerCase() === stateAid?.toLowerCase()) {
                const p = parseInt(new URLSearchParams(win.location.search).get('p') || '1', 10) || 1;
                const pages = state.videoData.pages;
                const pageCid = Array.isArray(pages) && pages[p - 1]?.cid ? pages[p - 1].cid : state.videoData.cid;
                if (pageCid) {
                    return {
                        cid: String(pageCid),
                        aid: state.videoData.aid ? String(state.videoData.aid) : null
                    };
                }
            }
        }

        if (state?.epInfo?.cid) {
            const epMatch = win.location.pathname.match(/\/ep(\d+)/i);
            if (!epMatch || String(state.epInfo.id) === epMatch[1]) {
                return {
                    cid: String(state.epInfo.cid),
                    aid: state.epInfo.aid ? String(state.epInfo.aid) : null
                };
            }
        }

        return null;
    }

    function getPlayerLoadedMemoryCount() {
        try {
            const arr = win.player?.danmaku?.getDanmakuX?.()?.manager?.dataBase?.dmArray;
            if (Array.isArray(arr)) return arr.length;
        } catch (_) {}
        return null;
    }

    // ==================== 5. 原生风格 UI 渲染与悬停详情 ====================
    function computeDisplayNumbers(st) {
        if (!st) return { rawCount: null, mergedCount: null, closed: false };

        let rawCount = null;
        if (st.pakkuRawCount !== null && st.pakkuRawCount > 0) {
            rawCount = st.pakkuRawCount;
        } else if (st.viewRawCount !== null) {
            rawCount = st.pakkuPeersCount !== null
                ? Math.max(st.viewRawCount, st.pakkuPeersCount)
                : st.viewRawCount;
        } else if (st.pakkuPeersCount !== null) {
            rawCount = st.pakkuPeersCount;
        }

        const mergedCount = st.pakkuMergedCount;
        if (rawCount !== null && mergedCount !== null && mergedCount > rawCount) {
            rawCount = mergedCount;
        }

        return {
            rawCount,
            mergedCount,
            closed: Boolean(st.closed)
        };
    }

    function buildTooltip(st, rawCount, mergedCount) {
        if (!st) return '正在获取当前分P实时弹幕数量…';
        const lines = [`当前分P实时弹幕统计 (CID: ${st.cid})`];

        if (st.closed) {
            lines.push('• 状态：当前视频已关闭弹幕');
            return lines.join('\n');
        }

        if (rawCount !== null) {
            const segText = st.totalSegments ? `（共 ${st.totalSegments} 个6分钟分片）` : '';
            lines.push(`• 实时弹幕池总数（合并前）：${rawCount.toLocaleString()} 条${segText}`);
        }

        if (mergedCount !== null) {
            let ratioText = '';
            if (rawCount && rawCount > mergedCount) {
                const saved = (((rawCount - mergedCount) / rawCount) * 100).toFixed(1);
                ratioText = `（合并精简 ${saved}%）`;
            }
            lines.push(`• pakku 合并/过滤后总数：${mergedCount.toLocaleString()} 条${ratioText}`);
        }

        const memCount = getPlayerLoadedMemoryCount();
        if (memCount !== null) {
            lines.push(`• 播放器当前已载入内存：${memCount.toLocaleString()} 条`);
        }

        const modeObj = DISPLAY_MODES.find(m => m.key === displayMode);
        lines.push(`• 当前显示格式：${modeObj ? modeObj.label : displayMode}`);
        lines.push('点击此处可切换显示格式');
        return lines.join('\n');
    }

    function ensureDomNodes() {
        const onlineDiv = win.document?.querySelector('.bpx-player-video-info-online');
        if (!onlineDiv || !onlineDiv.parentNode) return null;

        const parent = onlineDiv.parentNode;

        // 若 B站自身残留了空的或隐藏的原版节点，避免出现双逗号
        const nativeDivide = parent.querySelector(':scope > .bpx-player-video-info-divide:not([data-custom-dm])');
        const nativeDm = parent.querySelector(':scope > .bpx-player-video-info-dm:not([data-custom-dm])');
        if (nativeDivide) nativeDivide.style.display = 'none';
        if (nativeDm) nativeDm.style.display = 'none';

        let divideEl = parent.querySelector(':scope > .bili-custom-dm-divide');
        if (!divideEl) {
            divideEl = win.document.createElement('div');
            divideEl.className = 'bpx-player-video-info-divide bili-custom-dm-divide';
            divideEl.setAttribute('data-custom-dm', '1');
            divideEl.textContent = '，';
            divideEl.style.display = 'inline-block';
            parent.insertBefore(divideEl, onlineDiv.nextSibling);
        }

        let dmEl = parent.querySelector(':scope > .bili-custom-dm-wrap');
        if (!dmEl) {
            dmEl = win.document.createElement('div');
            dmEl.className = 'bili-custom-dm-wrap';
            dmEl.setAttribute('data-custom-dm', '1');
            dmEl.style.cssText = [
                'display: inline-flex',
                'align-items: center',
                'cursor: pointer',
                'user-select: none',
                'font-variant-numeric: tabular-nums'
            ].join(';');

            dmEl.addEventListener('click', (ev) => {
                ev.stopPropagation();
                cycleDisplayMode();
            });

            dmEl.addEventListener('mouseenter', () => {
                const st = currentCid ? statsByCid.get(currentCid) : null;
                const { rawCount, mergedCount } = computeDisplayNumbers(st);
                dmEl.title = buildTooltip(st, rawCount, mergedCount);
            });

            parent.insertBefore(dmEl, divideEl.nextSibling);
        }

        return dmEl;
    }

    function render() {
        const dmEl = ensureDomNodes();
        if (!dmEl) return;

        const st = currentCid ? statsByCid.get(currentCid) : null;
        const { rawCount, mergedCount, closed } = computeDisplayNumbers(st);

        if (closed) {
            dmEl.textContent = '弹幕已关闭';
            dmEl.title = buildTooltip(st, rawCount, mergedCount);
            return;
        }

        let numText = '-';
        if (displayMode === 'raw_only') {
            const val = rawCount ?? mergedCount;
            if (val !== null) numText = String(val);
        } else if (displayMode === 'merged_only') {
            const val = mergedCount ?? rawCount;
            if (val !== null) numText = String(val);
        } else {
            // 'merged_and_raw'
            if (mergedCount !== null && rawCount !== null && mergedCount !== rawCount) {
                numText = `${mergedCount} / ${rawCount}`;
            } else {
                const val = mergedCount ?? rawCount;
                if (val !== null) numText = String(val);
            }
        }

        // 使用安全的 DOM API 更新节点，兼容与原版完全一致的字体字重样式
        dmEl.textContent = '';
        dmEl.appendChild(win.document.createTextNode('已装填 '));
        const numSpan = win.document.createElement('span');
        numSpan.className = 'bpx-player-video-info-dm-num';
        numSpan.style.cssText = 'font-weight: 600; margin: 0 2px;';
        numSpan.textContent = numText;
        dmEl.appendChild(numSpan);
        dmEl.appendChild(win.document.createTextNode(' 条弹幕'));

        dmEl.title = buildTooltip(st, rawCount, mergedCount);
    }

    // ==================== 6. 状态轮询与 SPA 路由/切P/DOM 重建守护 ====================
    function tick() {
        const info = getLivePlayerInfo();
        if (info && info.cid) {
            if (info.cid !== currentCid) {
                currentCid = info.cid;
                currentAid = info.aid;
                seenCidCount += 1;

                getOrCreateStats(currentCid);
                render();
                fetchServerDanmakuMeta(currentCid, currentAid);

                // 仅在首屏首个 CID 时做一次延迟主动探询（防止极少数情况下 pakku 消息早于监听触发，且绝不跨 CID 串数据）
                if (seenCidCount === 1) {
                    const firstCid = currentCid;
                    setTimeout(() => {
                        const st = statsByCid.get(firstCid);
                        if (currentCid === firstCid && st && st.pakkuMergedCount === null) {
                            pendingPakkuCid = firstCid;
                            win.postMessage({ type: 'pakku_get_danmaku' }, '*');
                        }
                    }, 2500);
                }
            } else {
                // 若播放器因切换宽屏/剧场模式重新挂载了发送栏 DOM，自动补回显示节点
                if (!win.document?.querySelector('.bili-custom-dm-wrap')) {
                    render();
                }
                // 若首次请求因网络波动未取到服务端数量，自动补发一次
                const st = statsByCid.get(currentCid);
                if (st && st.viewRawCount === null && !st.fetchingView) {
                    fetchServerDanmakuMeta(currentCid, info.aid || currentAid);
                }
            }
        }
    }

    // 监听历史路由变化以实现毫秒级响应
    const wrapHistory = (method) => {
        const orig = win.history?.[method];
        if (typeof orig !== 'function') return;
        win.history[method] = function (...args) {
            const ret = orig.apply(this, args);
            setTimeout(tick, 100);
            setTimeout(tick, 600);
            return ret;
        };
    };
    wrapHistory('pushState');
    wrapHistory('replaceState');
    win.addEventListener('popstate', () => setTimeout(tick, 100));

    // 定时守护（兼容播放器内部无 URL 变化的自动连播 / 切集 / DOM 延迟挂载）
    setInterval(tick, 800);

    if (win.document.readyState === 'loading') {
        win.document.addEventListener('DOMContentLoaded', tick, { once: true });
    } else {
        tick();
    }
})();
