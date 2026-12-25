// 全站共享 Pointer Events 实时排序拖拽原语。
// 统一对齐首页页签（#listTabs）手感：无原生鬼影、实体浮起跟手、越过中点实时换位、
// 邻居 150ms FLIP 滑让、松手 140ms 落位、边缘渐变自动滚动 + 滚轮联动、Esc/失焦取消回滚。
window.QDRAGSORT = (() => {
  'use strict';

  const DEFAULT_THRESHOLD = 5;
  const DEFAULT_EDGE_ZONE = 40;
  const DEFAULT_MAX_SPEED = 18;
  const FLIP_MS = 150;
  const SETTLE_MS = 140;
  const EASE_OUT = 'cubic-bezier(.22,1,.36,1)';
  const DEFAULT_IGNORE = '[data-qdrag-ignore], button, input, select, textarea, a, .switch, .sw, .col-resizer, .qlist-resizer';

  let _suppressClickUntil = 0;
  let _clickGuardBound = false;

  function ensureClickGuard(){
    if(_clickGuardBound) return;
    _clickGuardBound = true;
    document.addEventListener('click', (e) => {
      if(performance.now() < _suppressClickUntil){
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    }, true);
  }

  function suppressNextClick(ms){
    ensureClickGuard();
    _suppressClickUntil = performance.now() + (typeof ms === 'number' ? ms : 90);
  }

  function isMotionReduced(){
    try{
      if(typeof window.isMotionReduced === 'function') return !!window.isMotionReduced();
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }catch(_e){
      return false;
    }
  }

  function hideTip(){
    const tip = document.getElementById('rcTip');
    if(tip) tip.classList.remove('show');
  }

  // 解析最近可滚动容器，避免弹窗内部列表与滚动体分离时自动滚动失效。
  function resolveScrollEl(container, axis, explicitScrollEl){
    if(typeof explicitScrollEl === 'function'){
      const r = explicitScrollEl(container);
      if(r) return r;
    } else if(explicitScrollEl){
      return explicitScrollEl;
    }
    let cur = container;
    while(cur && cur !== document.body && cur !== document.documentElement){
      const cs = getComputedStyle(cur);
      const ov = axis === 'x' ? cs.overflowX : cs.overflowY;
      if(ov === 'auto' || ov === 'scroll' || ov === 'overlay') return cur;
      cur = cur.parentElement;
    }
    return container;
  }

  function getStickyStartOffset(scrollEl, axis){
    if(!scrollEl || axis !== 'y') return 0;
    const thead = scrollEl.querySelector && scrollEl.querySelector('thead');
    if(!thead) return 0;
    const sr = scrollEl.getBoundingClientRect();
    const tr = thead.getBoundingClientRect();
    if(tr.height <= 0) return 0;
    if(tr.top <= sr.top + 4 && tr.bottom > sr.top){
      return Math.min(sr.height * 0.4, Math.max(0, tr.bottom - sr.top));
    }
    return 0;
  }

  // 邻近项使用 FLIP 从旧视觉位置平滑滑入新槽位，连续换位前先清理旧定时器防止过渡被截断。
  function animateFlip(el, axis, oldViewportStart){
    if(!el || isMotionReduced()) return;
    if(el._qdsFlipTimer){
      clearTimeout(el._qdsFlipTimer);
      el._qdsFlipTimer = 0;
    }
    el.style.transition = 'none';
    el.style.transform = '';
    const r = el.getBoundingClientRect();
    const newStart = axis === 'x' ? r.left : r.top;
    const delta = oldViewportStart - newStart;
    if(Math.abs(delta) < 0.5) return;
    el.style.transform = axis === 'x'
      ? `translate3d(${delta}px,0,0)`
      : `translate3d(0,${delta}px,0)`;
    void el.offsetWidth;
    el.style.transition = `transform ${FLIP_MS}ms ${EASE_OUT}`;
    el.style.transform = '';
    el._qdsFlipTimer = setTimeout(() => {
      el._qdsFlipTimer = 0;
      el.style.transition = '';
    }, FLIP_MS + 16);
  }

  function clearFlip(el){
    if(!el) return;
    if(el._qdsFlipTimer){
      clearTimeout(el._qdsFlipTimer);
      el._qdsFlipTimer = 0;
    }
    el.style.transition = '';
    el.style.transform = '';
  }

  // 松手平滑归位：将剩余跟手偏移过渡至 0，同时返回可被下次拖拽提前中断的 finish 回调。
  function settleTransform(el, curDelta, onDone){
    let finished = false;
    let timer = 0;
    const onEnd = (ev) => {
      if(ev && ev.target === el && ev.propertyName && ev.propertyName !== 'transform') return;
      finish();
    };
    const finish = () => {
      if(finished) return;
      finished = true;
      if(timer){ clearTimeout(timer); timer = 0; }
      if(el){
        el.removeEventListener('transitionend', onEnd);
        el.style.transition = '';
        el.style.transform = '';
        delete el.dataset.qdsDelta;
      }
      if(typeof onDone === 'function') onDone();
    };
    if(!isMotionReduced() && el && el.isConnected && Math.abs(curDelta) >= 1){
      el.addEventListener('transitionend', onEnd);
      el.style.transition = `transform ${SETTLE_MS}ms ${EASE_OUT}`;
      el.style.transform = 'translate3d(0,0,0)';
      timer = setTimeout(finish, SETTLE_MS + 30);
    } else {
      finish();
    }
    return finish;
  }

  // 边缘热区自动滚动控制器：按指针进入热区深度渐变加速，并在滚动回调内触发位置重算。
  function createAutoScroller(opts){
    const axis = opts.axis === 'x' ? 'x' : 'y';
    const edgeZone = opts.edgeZone || DEFAULT_EDGE_ZONE;
    const maxSpeed = opts.maxSpeed || DEFAULT_MAX_SPEED;
    const getScrollEl = typeof opts.getScrollEl === 'function'
      ? opts.getScrollEl
      : () => opts.scrollEl;
    const getPointer = opts.getPointer;
    const isActive = opts.isActive;
    const onScrolled = opts.onScrolled;
    const getStickyOffset = opts.getStickyOffset;

    let rafId = 0;

    function calcStep(sc){
      const pt = getPointer();
      const rect = sc.getBoundingClientRect();
      if(axis === 'x'){
        if(sc.scrollWidth <= sc.clientWidth + 1) return 0;
        const leftZone = rect.left + edgeZone;
        const rightZone = rect.right - edgeZone;
        if(pt.x < leftZone){
          const d = leftZone - pt.x;
          return -Math.min(maxSpeed, Math.max(2, Math.round(d * 0.34)));
        }
        if(pt.x > rightZone){
          const d = pt.x - rightZone;
          return Math.min(maxSpeed, Math.max(2, Math.round(d * 0.34)));
        }
        return 0;
      }
      if(sc.scrollHeight <= sc.clientHeight + 1) return 0;
      const stickyTop = typeof getStickyOffset === 'function'
        ? getStickyOffset(sc)
        : getStickyStartOffset(sc, 'y');
      const topZone = rect.top + stickyTop + edgeZone;
      const botZone = rect.bottom - edgeZone;
      if(pt.y < topZone){
        const d = topZone - pt.y;
        return -Math.min(maxSpeed, Math.max(2, Math.round(d * 0.34)));
      }
      if(pt.y > botZone){
        const d = pt.y - botZone;
        return Math.min(maxSpeed, Math.max(2, Math.round(d * 0.34)));
      }
      return 0;
    }

    function tick(){
      rafId = 0;
      if(!isActive()) return;
      const sc = getScrollEl();
      if(!sc) return;
      const step = calcStep(sc);
      if(step === 0) return;
      const before = axis === 'x' ? sc.scrollLeft : sc.scrollTop;
      if(axis === 'x') sc.scrollLeft += step;
      else sc.scrollTop += step;
      const after = axis === 'x' ? sc.scrollLeft : sc.scrollTop;
      if(after !== before){
        if(typeof onScrolled === 'function') onScrolled(sc);
        rafId = requestAnimationFrame(tick);
      }
    }

    function nudge(){
      if(!rafId && isActive()){
        const sc = getScrollEl();
        if(sc && calcStep(sc) !== 0){
          rafId = requestAnimationFrame(tick);
        }
      }
    }

    function stop(){
      if(rafId){
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    return { nudge, stop };
  }

  // 读取元素当前生效的 CSS translate 分量，用于扣除 FLIP 过渡期偏移，避免换位后下一帧误判回换抖动。
  function readTransformOffset(el, axis){
    if(!el) return 0;
    const tf = getComputedStyle(el).transform;
    if(!tf || tf === 'none') return 0;
    if(tf.startsWith('matrix3d(')){
      const parts = tf.slice(9, -1).split(',');
      if(parts.length >= 16){
        const v = parseFloat(axis === 'x' ? parts[12] : parts[13]);
        return Number.isFinite(v) ? v : 0;
      }
      return 0;
    }
    if(tf.startsWith('matrix(')){
      const parts = tf.slice(7, -1).split(',');
      if(parts.length >= 6){
        const v = parseFloat(axis === 'x' ? parts[4] : parts[5]);
        return Number.isFinite(v) ? v : 0;
      }
    }
    return 0;
  }

  // 计算元素在滚动容器内容坐标系下的真实布局起点（扣除自身拖拽 translate 或邻项 FLIP 偏移，免疫 offsetParent 差异）。
  function layoutPosInScroll(el, scrollEl, axis, ownDelta){
    const er = el.getBoundingClientRect();
    const sr = scrollEl.getBoundingClientRect();
    let delta = ownDelta || 0;
    if(!delta && el._qdsFlipTimer){
      delta = readTransformOffset(el, axis);
    }
    if(axis === 'x'){
      return (er.left - delta - sr.left) + scrollEl.scrollLeft;
    }
    return (er.top - delta - sr.top) + scrollEl.scrollTop;
  }

  function itemSize(el, axis){
    const r = el.getBoundingClientRect();
    return axis === 'x' ? r.width : r.height;
  }

  // 线性实时排序绑定：适用于快捷栏弹窗行、重写动作行、主表/子表表头列序等无嵌套层级场景。
  function bindLinear(opts){
    const container = opts && opts.container;
    if(!container) return null;
    if(container._qdsLinearUnbind){
      container._qdsLinearUnbind();
    }

    const axis = opts.axis === 'x' ? 'x' : 'y';
    const threshold = typeof opts.threshold === 'number' ? opts.threshold : DEFAULT_THRESHOLD;
    const ignoreSel = opts.ignoreSelector != null ? opts.ignoreSelector : DEFAULT_IGNORE;
    const draggingClass = opts.draggingClass || 'qds-dragging';
    const containerClass = opts.containerClass || 'qds-reordering';
    let activeSettle = null;

    const getItems = () => {
      if(typeof opts.getItems === 'function') return opts.getItems(container) || [];
      return Array.from(container.children).filter(el => !opts.itemSelector || el.matches(opts.itemSelector));
    };

    const isMovable = (el) => {
      if(!el || el.parentElement !== container) return false;
      if(opts.itemSelector && !el.matches(opts.itemSelector)) return false;
      if(typeof opts.isPinned === 'function' && opts.isPinned(el)) return false;
      if(el.style && el.style.display === 'none') return false;
      return true;
    };

    const onPointerDown = (e) => {
      if(e.button !== 0) return;
      if(typeof opts.isDisabled === 'function' && opts.isDisabled()) return;

      const rawTarget = e.target;
      if(!rawTarget || !rawTarget.closest) return;
      if(ignoreSel && rawTarget.closest(ignoreSel)) return;
      if(opts.handleSelector && !rawTarget.closest(opts.handleSelector)) return;

      const itemEl = opts.itemSelector ? rawTarget.closest(opts.itemSelector) : rawTarget;
      if(!itemEl || itemEl.parentElement !== container || !isMovable(itemEl)) return;
      if(typeof opts.canDrag === 'function' && !opts.canDrag(itemEl, e)) return;

      if(typeof activeSettle === 'function') activeSettle();

      const scrollEl = resolveScrollEl(container, axis, opts.scrollEl);
      const startX = e.clientX;
      const startY = e.clientY;
      let lastX = startX;
      let lastY = startY;
      let dragging = false;
      let didMove = false;
      let grabOffset = 0;
      let curDelta = 0;
      let dragSize = 0;
      let initialSnapshot = null;

      const ctx = {
        container,
        scrollEl,
        itemEl,
        axis,
        didMove: false,
      };

      const scroller = createAutoScroller({
        axis,
        edgeZone: opts.edgeZone || DEFAULT_EDGE_ZONE,
        maxSpeed: opts.maxSpeed || DEFAULT_MAX_SPEED,
        scrollEl,
        getPointer: () => ({ x: lastX, y: lastY }),
        isActive: () => dragging,
        getStickyOffset: opts.getStickyOffset,
        onScrolled: () => applyPos(),
      });

      const applyPos = () => {
        if(!dragging) return;
        const sr = scrollEl.getBoundingClientRect();
        const pointerContent = axis === 'x'
          ? (lastX - sr.left) + scrollEl.scrollLeft
          : (lastY - sr.top) + scrollEl.scrollTop;
        const desiredStart = pointerContent - grabOffset;

        const movables = getItems().filter(isMovable);
        if(!movables.length) return;
        const firstEl = movables[0];
        const lastEl = movables[movables.length - 1];
        const minStart = layoutPosInScroll(firstEl, scrollEl, axis, firstEl === itemEl ? curDelta : 0);
        const lastStart = layoutPosInScroll(lastEl, scrollEl, axis, lastEl === itemEl ? curDelta : 0);
        const lastEnd = lastStart + itemSize(lastEl, axis);
        const maxStart = Math.max(minStart, lastEnd - dragSize);
        const clampedStart = Math.min(maxStart, Math.max(minStart, desiredStart));
        const clampedEnd = clampedStart + dragSize;

        // 向前换位：前缘越过前邻中点即换位（与向后条件互补防震荡）
        let prev = itemEl.previousElementSibling;
        while(prev){
          if(!isMovable(prev)) break;
          const prevStart = layoutPosInScroll(prev, scrollEl, axis, 0);
          const prevSize = itemSize(prev, axis);
          const prevMid = prevStart + prevSize * 0.5;
          if(clampedStart < prevMid){
            const prevRect = prev.getBoundingClientRect();
            const prevOldVis = axis === 'x' ? prevRect.left : prevRect.top;
            container.insertBefore(itemEl, prev);
            didMove = true;
            ctx.didMove = true;
            if(typeof opts.onSwap === 'function') opts.onSwap(itemEl, prev, -1, ctx);
            animateFlip(prev, axis, prevOldVis);
            prev = itemEl.previousElementSibling;
          } else {
            break;
          }
        }

        // 向后换位：后缘越过后邻中点即换位
        let next = itemEl.nextElementSibling;
        while(next){
          if(!isMovable(next)) break;
          const nextStart = layoutPosInScroll(next, scrollEl, axis, 0);
          const nextSize = itemSize(next, axis);
          const nextMid = nextStart + nextSize * 0.5;
          if(clampedEnd > nextMid){
            const nextRect = next.getBoundingClientRect();
            const nextOldVis = axis === 'x' ? nextRect.left : nextRect.top;
            container.insertBefore(next, itemEl);
            didMove = true;
            ctx.didMove = true;
            if(typeof opts.onSwap === 'function') opts.onSwap(itemEl, next, 1, ctx);
            animateFlip(next, axis, nextOldVis);
            next = itemEl.nextElementSibling;
          } else {
            break;
          }
        }

        const itemLayout = layoutPosInScroll(itemEl, scrollEl, axis, curDelta);
        curDelta = clampedStart - itemLayout;
        itemEl.dataset.qdsDelta = String(curDelta);
        itemEl.style.transform = axis === 'x'
          ? `translate3d(${curDelta}px,0,0)`
          : `translate3d(0,${curDelta}px,0)`;
      };

      const onScroll = () => {
        if(!dragging) return;
        applyPos();
      };

      // 拖拽期间支持滚轮联动：横向列表自动将纵向滚轮转为横向滚动，纵向列表直接联动容器滚动。
      const onWheel = (ev) => {
        if(!dragging) return;
        if(axis === 'x'){
          if(scrollEl.scrollWidth > scrollEl.clientWidth + 1){
            const delta = Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) ? ev.deltaY : ev.deltaX;
            if(delta !== 0){
              ev.preventDefault();
              scrollEl.scrollLeft += delta;
              applyPos();
            }
          }
          return;
        }
        if(scrollEl.scrollHeight > scrollEl.clientHeight + 1 && ev.deltaY !== 0){
          ev.preventDefault();
          scrollEl.scrollTop += ev.deltaY;
          applyPos();
        }
      };

      const onKeyDown = (ev) => {
        if(ev.key === 'Escape' && dragging){
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          finishDrag(true);
        }
      };

      const onMove = (ev) => {
        lastX = ev.clientX;
        lastY = ev.clientY;
        if(!dragging){
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          const primary = axis === 'x' ? Math.abs(dx) : Math.abs(dy);
          if(primary < threshold) return;
          dragging = true;
          hideTip();
          initialSnapshot = Array.from(container.children);
          dragSize = itemSize(itemEl, axis);
          const sr = scrollEl.getBoundingClientRect();
          const startPointerContent = axis === 'x'
            ? (startX - sr.left) + scrollEl.scrollLeft
            : (startY - sr.top) + scrollEl.scrollTop;
          const startItemLayout = layoutPosInScroll(itemEl, scrollEl, axis, 0);
          grabOffset = Math.min(dragSize, Math.max(0, startPointerContent - startItemLayout));
          container.classList.add(containerClass);
          itemEl.classList.add(draggingClass);
          itemEl.style.transition = 'none';
          document.body.classList.add('qds-body-dragging');
          if(typeof opts.onStart === 'function') opts.onStart(ctx);
          scrollEl.addEventListener('scroll', onScroll, { passive: true });
          window.addEventListener('wheel', onWheel, { passive: false, capture: true });
          window.addEventListener('keydown', onKeyDown, true);
        }
        ev.preventDefault();
        applyPos();
        scroller.nudge();
      };

      const restoreSnapshot = () => {
        if(!initialSnapshot) return;
        initialSnapshot.forEach(node => {
          clearFlip(node);
          if(node.parentElement === container) container.appendChild(node);
        });
      };

      const finishDrag = (cancelled) => {
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('pointerup', onUp, true);
        document.removeEventListener('pointercancel', onCancelEv, true);
        window.removeEventListener('blur', onCancelEv);
        scrollEl.removeEventListener('scroll', onScroll);
        window.removeEventListener('wheel', onWheel, true);
        window.removeEventListener('keydown', onKeyDown, true);
        scroller.stop();

        if(!dragging) return;
        dragging = false;
        document.body.classList.remove('qds-body-dragging');
        suppressNextClick(90);

        if(cancelled){
          restoreSnapshot();
          itemEl.classList.remove(draggingClass);
          itemEl.style.transition = '';
          itemEl.style.transform = '';
          delete itemEl.dataset.qdsDelta;
          container.classList.remove(containerClass);
          if(typeof opts.onCancel === 'function') opts.onCancel(ctx);
          return;
        }

        const deltaAtDrop = curDelta;
        activeSettle = settleTransform(itemEl, deltaAtDrop, () => {
          activeSettle = null;
          itemEl.classList.remove(draggingClass);
          container.classList.remove(containerClass);
          if(typeof opts.onCommit === 'function') opts.onCommit(ctx);
        });
      };

      const onUp = () => finishDrag(false);
      const onCancelEv = () => finishDrag(true);

      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
      document.addEventListener('pointercancel', onCancelEv, true);
      window.addEventListener('blur', onCancelEv);
    };

    container.addEventListener('pointerdown', onPointerDown);
    const unbind = () => {
      container.removeEventListener('pointerdown', onPointerDown);
      if(typeof activeSettle === 'function') activeSettle();
      delete container._qdsLinearUnbind;
    };
    container._qdsLinearUnbind = unbind;
    return unbind;
  }

  return {
    DEFAULT_THRESHOLD,
    DEFAULT_EDGE_ZONE,
    DEFAULT_MAX_SPEED,
    DEFAULT_IGNORE,
    isMotionReduced,
    hideTip,
    suppressNextClick,
    resolveScrollEl,
    getStickyStartOffset,
    animateFlip,
    clearFlip,
    settleTransform,
    createAutoScroller,
    layoutPosInScroll,
    itemSize,
    bindLinear,
  };
})();
