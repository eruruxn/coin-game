'use strict';
/* Lv2 Bot(計画書§4「人間模倣」)。game.html の後に読み込み、AGENTS に登録する。
 *
 * 目標の選び方は Lv1 と同じ(箱があれば最も近い箱、なければ最も近いコイン)。
 * 変えるのは動かし方だけで、受動的な統計(切り替え間隔・斜めの割合・無入力・曲率)を
 * 人間に寄せる。イベントの事前知識は持たない:
 *   E1 板は「通れないもの」として端へ回り込む(押し付けたまま横のキーを足して滑る)
 *   E2 見た目の報酬(近い・派手)を優先する → Lv1 と同じく罠を取る
 *   E3 反転を補正しない
 * 乱数は Math.random を使う。game.html の prng(seed 付き)を使うとコイン配置が変わる。
 */
const BotL2 = (() => {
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

  function nearest(view) {
    const pc = { x: view.player.x + view.player.size / 2, y: view.player.y + view.player.size / 2 };
    const boxes = view.objects.filter((o) => o.type === 'box');
    let best = null, bd = Infinity;
    for (const t of (boxes.length ? boxes : view.coins)) {
      const tx = t.x + t.size / 2, ty = t.y + t.size / 2;
      const d = Math.hypot(tx - pc.x, ty - pc.y);
      if (d < bd) { bd = d; best = { dx: tx - pc.x, dy: ty - pc.y }; }
    }
    return best;
  }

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
    reset() { keys = []; holdUntil = 0; waitUntil = uni(P.START_MS); rollTo = null; prev = null; stuckMs = 0; side = null; score = 0; },
    step(view, dt) {
      const now = view.t_ms, p = view.player;
      /* 板に押し付けて動けないとき:今のキーに横のキーを足して板に沿って滑る(回り込み) */
      const moved = !prev || Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y) > 0.01;
      prev = { x: p.x, y: p.y };
      const board = view.objects.find((o) => o.blocking);
      stuckMs = (!moved && keys.length && board) ? stuckMs + dt * 1000 : 0;
      if (stuckMs > P.STUCK_MS && !side) {
        const t = nearest(view) || { dx: 1, dy: 1 };
        side = keys.some(isX) ? keyOf('y', t.dy || 1) : keyOf('x', t.dx || 1);
        keys = keys.filter((k) => isX(k) !== isX(side)).concat(side);
        return keys;
      }
      /* 横へ滑って板の端を越えたら(または板が消えたら)横のキーを離す */
      const cleared = board && (isX(side) ? p.x + p.size <= board.x || p.x >= board.x + board.w
                                          : p.y + p.size <= board.y || p.y >= board.y + board.h);
      if (side && (!board || cleared || stuckMs > 1500)) { keys = keys.filter((k) => k !== side); side = null; }
      if (side) return keys;

      /* コインを取った直後は、人間の反応の遅れの分だけ今のキーのまま進む(ときどき一度離す) */
      if (view.score > score) {
        score = view.score;
        waitUntil = now + pick(P.REACT_MS);
        rollTo = null; holdUntil = 0;
        if (Math.random() < P.IDLE_P) { keys = []; waitUntil = now + uni(P.IDLE_MS); }
        return keys;
      }
      score = view.score;
      if (now < waitUntil) return keys;
      if (rollTo) { keys = [rollTo]; rollTo = null; }   // 一瞬の両方押しを終えて次のキーだけにする

      const t = nearest(view);
      if (!t) { keys = []; return keys; }
      /* 決め直すのは、押し続ける時間が切れたとき・押しているキーが目標を通り過ぎたとき・
         1軸で進んでいてその軸が揃ったとき */
      const passed = keys.some((k) => (isX(k) ? keyOf('x', t.dx) : keyOf('y', t.dy)) !== k);
      const aligned = keys.length === 1 && Math.abs(isX(keys[0]) ? t.dx : t.dy) <= align;
      if (keys.length && now < holdUntil && !passed && !aligned) return keys;
      /* 斜めで片方の軸だけ通り過ぎたら、そのキーを離してもう片方で進む(逆向きへ折り返さない) */
      const ok = keys.filter((k) => (isX(k) ? keyOf('x', t.dx) : keyOf('y', t.dy)) === k);
      if (passed && keys.length === 2 && ok.length === 1 && Math.abs(isX(ok[0]) ? t.dx : t.dy) > align) {
        keys = ok;
        holdUntil = now + pick(P.SINGLE_MS);
        return keys;
      }
      const next = plan(t, now, keys.length > 0 && now >= holdUntil && !passed && !aligned);
      /* 直交する軸へ切り替えるとき、ときどき一瞬だけ前のキーと次のキーを両方押す(逆向きどうしは押さない) */
      if (keys.length === 1 && next.length === 1 && isX(keys[0]) !== isX(next[0]) && Math.random() < P.ROLL_P) {
        keys = [keys[0], next[0]];
        rollTo = next[0];
        waitUntil = now + uni(P.ROLL_MS);
        return keys;
      }
      keys = next;
      return keys;
    },
  };
})();
AGENTS['bot-l2'] = BotL2;
