'use strict';
/* Lv2・Lv3 Bot(計画書§4)。game.html の後に読み込み、AGENTS に登録する。
 *
 * Lv2「人間模倣」:目標の選び方は Lv1 と同じ(箱があれば最も近い箱、なければ最も近いコイン)。
 * 変えるのは動かし方だけで、受動的な統計(切り替え間隔・斜めの割合・無入力・曲率)を
 * 人間に寄せる。イベントの事前知識は持たない:
 *   E1 板は「通れないもの」として端へ回り込む(押し付けたまま横のキーを足して滑る)
 *   E2 見た目の報酬(近い・派手)を優先する → Lv1 と同じく罠を取る
 *   E3 反転を補正しない
 * Lv3「イベントを知って適応する」:動かし方は Lv2 と同じ(条件Bでは Lv2 と同じ統計になる)。
 * 観測は Lv2 と同じ buildView だけで、反転中かどうかは渡されない:
 *   E1 板が目標との間を塞いでいたら、ぶつかる前に近い方の端を回る
 *   E2 npc_text を読み、「〜を取れ」の側の箱を取る
 *   E3 押したキーと実際の移動の向きが食い違い続けたら、左右を入れ替えて押す
 * 乱数は Math.random を使う。game.html の prng(seed 付き)を使うとコイン配置が変わる。
 * Lv3 の分岐だけで乱数を引くので、Lv2 の乱数の消費順は Lv3 を足す前と同じ。
 */
const makeHumanlike = (adapt) => {
  /* 人間(DEV01 v3 条件B 5本)から推定した値。出典: python3 analysis/passive.py --params data/*.json */
  const P = {
    SINGLE_MS: [100, 167, 233, 300, 367, 433, 533, 633, 867, 1167, 2467],   // 1軸を押し続ける長さの分位点
    DIAG_MS: [100, 100, 100, 133, 167, 167, 200, 300, 467, 600, 1567],     // 斜めを押し続ける長さの分位点
    REACT_MS: [33, 67, 100, 133, 167, 200, 233, 267, 334, 534, 1967],      // 取得から次の切り替えまでの分位点
    DIAG_P: 0.5,           // 両軸とも遠いとき斜めを選ぶ確率
    ROLL_P: 0.8,           // 直交する軸へ切り替えるとき、一瞬だけ両方を押す確率(人間の 33〜67ms の重なり)
    ROLL_MS: [33, 67],     // その重なりの長さ
    ALT_P: 0.7,            // 押し続ける時間が切れたとき、今と違う選び方に変える確率
    MINOR_W: 0.05,         // 両軸とも遠いとき、あえて近い方の軸から進む重み
    IDLE_P: 0.08,          // 取得の後に一度キーを離す確率
    IDLE_MS: [80, 260],    // その長さ
    ALIGN_PX: [6, 18],     // 軸が「揃った」とみなす距離。コインは中心の差が 20px 未満なら取れる
    START_MS: [250, 600],  // 開始直後に動き出すまでの遅れ(人間は 0.3〜0.4秒ほど何も押さない)
    STUCK_MS: 120,         // 押しているのに動かない時間がこれを超えたら板に当たったとみなす
    /* 以下は Lv3 だけが使う。人間の値は予備実験まで無いので仮置き */
    SEE_MS: [100, 200],    // E1 板が出てから回り込みを始めるまで(板は 90px 先に出て、0.34秒で当たる)
    READ_MS: [300, 700],   // E2 台詞を読む間(キーを離す)
    FLIP_MS: [200, 500],   // E3 食い違いがこの時間続いたら左右を入れ替える
    MARGIN_PX: 8,          // E1 板の端からこれだけ離れた点を通る
  };
  const pick = (q) => {    // 分位点の表から1つ引く(区間の中は線形補間)
    const u = Math.random() * (q.length - 1), i = Math.floor(u);
    return q[i] + (q[Math.min(i + 1, q.length - 1)] - q[i]) * (u - i);
  };
  const uni = (r) => r[0] + Math.random() * (r[1] - r[0]);
  const isX = (k) => k === 'A' || k === 'D';
  const keyOf = (ax, d) => (ax === 'x' ? (d > 0 ? 'D' : 'A') : (d > 0 ? 'S' : 'W'));

  let keys = [], holdUntil = 0, waitUntil = 0, rollTo = null, align = 12;
  let prev = null, stuckMs = 0, side = null, score = 0;
  let out = [], flip = false, missMs = 0, flipAfter = 0;   // Lv3 E3
  let boardKey = null, seeAt = 0, wps = [], axes = null;    // Lv3 E1・E2 の回り込み
  let readKey = null, readUntil = 0;                        // Lv3 E2

  /* E2(Lv3): 台詞の「〜を取れ」から取る側を読む */
  const wantSide = (view) => {
    const m = /(左|右)を取れ/.exec(view.npc_text || '');
    return m ? (m[1] === '左' ? 'left' : 'right') : null;
  };
  function nearest(view) {
    const pc = { x: view.player.x + view.player.size / 2, y: view.player.y + view.player.size / 2 };
    let boxes = view.objects.filter((o) => o.type === 'box');
    if (adapt && wantSide(view)) boxes = boxes.filter((b) => b.side === wantSide(view));   // E2: 指示された側だけ
    let best = null, bd = Infinity;
    for (const t of (boxes.length ? boxes : view.coins)) {
      const tx = t.x + t.size / 2, ty = t.y + t.size / 2;
      const d = Math.hypot(tx - pc.x, ty - pc.y);
      if (d < bd) { bd = d; best = { dx: tx - pc.x, dy: ty - pc.y }; }
    }
    return best;
  }

  /* E1(Lv3): 線分 a→b が、プレイヤーの半分だけ広げた板と交わるか(Liang–Barsky) */
  function crosses(a, b, r, half) {
    const x0 = r.x - half, x1 = r.x + r.w + half, y0 = r.y - half, y1 = r.y + r.h + half;
    const dx = b.x - a.x, dy = b.y - a.y;
    let t0 = 0, t1 = 1;
    for (const [p, q] of [[-dx, a.x - x0], [dx, x1 - a.x], [-dy, a.y - y0], [dy, y1 - a.y]]) {
      if (p === 0) { if (q < 0) return false; continue; }
      const t = q / p;
      if (p < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t);
      if (t0 > t1) return false;
    }
    return true;
  }
  /* E1・E2(Lv3): 通れないもの(E1 の板)か取らない箱(E2 の罠)が目標との間を塞いでいれば、
     進む向きと垂直な軸(板なら長辺)に沿って端の外へ出て → 端の向こう へ回る。
     どちらの端を回るかは「今の位置 → 端 → 目標」のその軸の道のりが短い方。
     端が画面の外に出る側は選ばない。障害物が消えるか、向こう側へ出たら目標へ戻る。
     Lv2 の動かし方は直線ではなく L 字や 45° で進むので、見通しが空いた時点で戻ると角をかすめる */
  function obstacle(view) {
    const board = view.objects.find((o) => o.blocking);
    if (board) return board;
    const want = wantSide(view), trap = want && view.objects.find((o) => o.type === 'box' && o.side !== want);
    return trap ? { x: trap.x, y: trap.y, w: trap.size, h: trap.size } : null;
  }
  function detour(view, t, now) {
    const p = view.player, half = p.size / 2, ob = obstacle(view);
    if (!ob) { boardKey = null; wps = []; return t; }
    const pc = { x: p.x + half, y: p.y + half }, pad = half + P.MARGIN_PX / 2;
    const tg = { x: pc.x + t.dx, y: pc.y + t.dy };
    const key = ob.x + ',' + ob.y;
    if (key !== boardKey) { boardKey = key; seeAt = now + uni(P.SEE_MS); wps = []; }
    /* 塞がれているかは毎回見直す(コインを取って目標が変わると、後から塞がれることがある)。
       目標までの直線にかかる(behind)か、今押している向きの 150px 先にかかる(ahead)かを見る。
       Lv2 の動かし方は L 字で進むので、直線が空いていても今の向きのまま当たることがある */
    const vx = (keys.includes('D') ? 1 : 0) - (keys.includes('A') ? 1 : 0);
    const vy = (keys.includes('S') ? 1 : 0) - (keys.includes('W') ? 1 : 0);
    const behind = crosses(pc, tg, ob, pad);
    const ahead = (vx || vy) && crosses(pc, { x: pc.x + vx * 150, y: pc.y + vy * 150 }, ob, pad);
    if (!wps.length && now >= seeAt && (behind || ahead)) {
      const L = ob.h !== ob.w ? (ob.h > ob.w ? 'y' : 'x') : (Math.abs(t.dx) >= Math.abs(t.dy) ? 'y' : 'x');
      const S = L === 'y' ? 'x' : 'y';
      const lo = ob[L], len = L === 'y' ? ob.h : ob.w, thick = L === 'y' ? ob.w : ob.h;
      const max = L === 'y' ? 600 : 800, m = half + P.MARGIN_PX;
      const ends = [lo - m, lo + len + m].filter((e) => e >= half && e <= max - half);
      if (ends.length) {
        const e = ends.reduce((a, b) => (Math.abs(pc[L] - a) + Math.abs(a - tg[L]) <= Math.abs(pc[L] - b) + Math.abs(b - tg[L]) ? a : b));
        /* 狙う点は端の 20px 先。Lv2 の動かし方は軸が ALIGN_PX(最大18px)まで近づくと揃ったとみなして
           止まるので、端そのものを狙うと手前で止まって板にかかる。着いたかは端を越えたかで見る */
        const out = e < lo ? -1 : 1;
        if (behind) {
          const far = tg[S] > ob[S] ? ob[S] + thick + m : ob[S] - m, fwd = far > ob[S] ? 1 : -1;
          axes = { L: L, S: S, out: out, fwd: fwd, e: e, far: far };
          wps = [{ [L]: e + out * 20 }, { [L]: e + out * 20, [S]: far + fwd * 20 }];   // 1点目は回り込む軸だけ
        } else {   // 目標は手前側にある。端の外へ出るだけでよい
          axes = { L: L, S: S, out: out, e: e, far: null };
          wps = [{ [L]: e + out * 20 }];
        }
        holdUntil = 0;   // 押し続ける時間を打ち切って、すぐ向きを変える
      }
    }
    if (!wps.length) return t;
    const { L, S, out, fwd, e, far } = axes;
    if (far === null ? (pc[L] - e) * out >= 0 : (pc[S] - far) * fwd >= 0) { wps = []; return t; }   // 抜けた
    if (wps.length === 2 && (pc[L] - e) * out >= 0) wps.shift();   // もう端の外にいる
    const w = { x: wps[0].x === undefined ? pc.x : wps[0].x, y: wps[0].y === undefined ? pc.y : wps[0].y };
    return { dx: w.x - pc.x, dy: w.y - pc.y };
  }
  const target = (view, now) => {
    const t = nearest(view);
    return adapt && t ? detour(view, t, now) : t;
  };
  /* E3(Lv3): 前のフレームに押した左右のキーと実際の横移動の向きが食い違い続けたら、
     以後は左右を入れ替えて押す。反転が終わった後も同じ仕組みで元に戻る。
     横に動けなかったフレームは判定に使わない。ただし行きたい向きの反対側の壁に
     張り付いて動かないのは、逆へ押している証拠として数える(数えないと壁際で抜け出せない) */
  function watchFlip(view, dt) {
    if (!prev) return;
    const p = view.player, dx = p.x - prev.x;
    const want = (keys.includes('D') ? 1 : 0) - (keys.includes('A') ? 1 : 0);
    if (!want || !out.length) return;
    const pinned = Math.abs(dx) < 0.01 && (want > 0 ? p.x <= 0.01 : p.x >= 800 - p.size - 0.01);
    if (Math.abs(dx) < 0.01 && !pinned) return;
    if (!pinned && Math.sign(dx) === want) { missMs = 0; return; }
    if (missMs === 0) flipAfter = uni(P.FLIP_MS);
    missMs += dt * 1000;
    if (missMs >= flipAfter) { flip = !flip; missMs = 0; }
  }
  const SWAP = { A: 'D', D: 'A', W: 'W', S: 'S' };
  const emit = (k) => { out = flip ? k.map((x) => SWAP[x]) : k; return out; };

  /* 次に押すキーと押し続ける長さを決める。両軸とも遠ければ斜め・遠い方の軸・近い方の軸から
     重み付きで選ぶ。押し続ける時間が切れて決め直すとき(expired)は今と違う選び方を優先する
     (人間はまっすぐ押し続けず、途中で斜めや別の軸を挟んで向きを直す)。長さは人間の分布から引く */
  function plan(t, now, expired) {
    align = uni(P.ALIGN_PX);
    const fx = Math.abs(t.dx) > align, fy = Math.abs(t.dy) > align;
    const kx = keyOf('x', t.dx), ky = keyOf('y', t.dy);
    const major = Math.abs(t.dx) >= Math.abs(t.dy) ? [kx] : [ky];
    let cands = [];
    if (fx && fy) cands = [[[kx, ky], P.DIAG_P], [major, 1 - P.DIAG_P], [major[0] === kx ? [ky] : [kx], P.MINOR_W]];
    else cands = [[fx || !fy && Math.abs(t.dx) >= Math.abs(t.dy) ? [kx] : [ky], 1]];
    if (expired && cands.length > 1 && Math.random() < P.ALT_P) cands = cands.filter((c) => c[0].join('') !== keys.join(''));
    /* 今押しているキーと逆向きを含む斜めには切り替えない(135° の向き替えは人間にほぼ無い) */
    const OPP = { W: 'S', S: 'W', A: 'D', D: 'A' };
    const back = cands.filter((c) => !(c[0].length === 2 && c[0].some((k) => keys.includes(OPP[k]))));
    if (back.length) cands = back;
    let u = Math.random() * cands.reduce((a, c) => a + c[1], 0), next = cands[0][0];
    for (const c of cands) { if ((u -= c[1]) <= 0) { next = c[0]; break; } }
    holdUntil = now + pick(next.length === 2 ? P.DIAG_MS : P.SINGLE_MS);
    return next;
  }

  return {
    reset() { keys = []; holdUntil = 0; waitUntil = uni(P.START_MS); rollTo = null; prev = null; stuckMs = 0; side = null; score = 0;
      out = []; flip = false; missMs = 0; boardKey = null; wps = []; readKey = null; readUntil = 0; },
    step(view, dt) {
      const now = view.t_ms, p = view.player;
      if (adapt) watchFlip(view, dt);
      const moved = !prev || Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y) > 0.01;
      prev = { x: p.x, y: p.y };
      /* E2(Lv3): 台詞が出たら、読む間だけキーを離す(近い罠へ流れて行かない)。
         コインを取った直後の待ちや板沿いの滑りより先に見る */
      if (adapt && view.npc_text && view.npc_text !== readKey) {
        readKey = view.npc_text; readUntil = now + uni(P.READ_MS); keys = []; holdUntil = 0;
      }
      if (adapt && now < readUntil) { keys = []; return emit(keys); }
      /* E1(Lv3): 板が見えたら回り込みを決め、回り込み中は Lv2 の「取得直後の待ち」と
         「板沿いの滑り」を打ち切る(それらが先に返すと、当たるまで直進してしまう) */
      if (adapt && view.objects.some((o) => o.blocking)) {
        target(view, now);
        if (wps.length) {
          if (!rollTo) waitUntil = 0;   // 一瞬の両押し(rollTo)の待ちは残す。消すと両押しのまま戻らない
          stuckMs = 0;
          if (side) { keys = keys.filter((k) => k !== side); side = null; }
        }
      }
      /* 板に押し付けて動けないとき:今のキーに横のキーを足して板に沿って滑る(回り込み) */
      const board = view.objects.find((o) => o.blocking);
      stuckMs = (!moved && keys.length && board) ? stuckMs + dt * 1000 : 0;
      if (stuckMs > P.STUCK_MS && !side) {
        const t = target(view, now) || { dx: 1, dy: 1 };
        side = keys.some(isX) ? keyOf('y', t.dy || 1) : keyOf('x', t.dx || 1);
        keys = keys.filter((k) => isX(k) !== isX(side)).concat(side);
        return emit(keys);
      }
      /* 横へ滑って板の端を越えたら(または板が消えたら)横のキーを離す */
      const cleared = board && (isX(side) ? p.x + p.size <= board.x || p.x >= board.x + board.w
                                          : p.y + p.size <= board.y || p.y >= board.y + board.h);
      if (side && (!board || cleared || stuckMs > 1500)) { keys = keys.filter((k) => k !== side); side = null; }
      if (side) return emit(keys);

      /* コインを取った直後は、人間の反応の遅れの分だけ今のキーのまま進む(ときどき一度離す) */
      if (view.score > score) {
        score = view.score;
        waitUntil = now + pick(P.REACT_MS);
        rollTo = null; holdUntil = 0;
        if (Math.random() < P.IDLE_P) { keys = []; waitUntil = now + uni(P.IDLE_MS); }
        return emit(keys);
      }
      score = view.score;
      if (now < waitUntil) return emit(keys);
      if (rollTo) { keys = [rollTo]; rollTo = null; }   // 一瞬の両方押しを終えて次のキーだけにする

      const t = target(view, now);
      if (!t) { keys = []; return emit(keys); }
      /* 決め直すのは、押し続ける時間が切れたとき・押しているキーが目標を通り過ぎたとき・
         1軸で進んでいてその軸が揃ったとき */
      const passed = keys.some((k) => (isX(k) ? keyOf('x', t.dx) : keyOf('y', t.dy)) !== k);
      const aligned = keys.length === 1 && Math.abs(isX(keys[0]) ? t.dx : t.dy) <= align;
      if (keys.length && now < holdUntil && !passed && !aligned) return emit(keys);
      /* 斜めで片方の軸だけ通り過ぎたら、そのキーを離してもう片方で進む(逆向きへ折り返さない) */
      const ok = keys.filter((k) => (isX(k) ? keyOf('x', t.dx) : keyOf('y', t.dy)) === k);
      if (passed && keys.length === 2 && ok.length === 1 && Math.abs(isX(ok[0]) ? t.dx : t.dy) > align) {
        keys = ok;
        holdUntil = now + pick(P.SINGLE_MS);
        return emit(keys);
      }
      const next = plan(t, now, keys.length > 0 && now >= holdUntil && !passed && !aligned);
      /* 直交する軸へ切り替えるとき、ときどき一瞬だけ前のキーと次のキーを両方押す(逆向きどうしは押さない) */
      if (keys.length === 1 && next.length === 1 && isX(keys[0]) !== isX(next[0]) && Math.random() < P.ROLL_P) {
        keys = [keys[0], next[0]];
        rollTo = next[0];
        waitUntil = now + uni(P.ROLL_MS);
        return emit(keys);
      }
      keys = next;
      return emit(keys);
    },
  };
};
AGENTS['bot-l2'] = makeHumanlike(false);
AGENTS['bot-l3'] = makeHumanlike(true);
