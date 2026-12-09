'use strict';
/* Lv2・Lv3 Bot(計画書§4)。game.html の後に読み込み、AGENTS に登録する。
 *
 * Lv2「人間模倣」:目標の選び方は Lv1 と同じ(箱があれば最も近い箱、なければご褒美、なければ最も近いコイン)。
 * 変えるのは動かし方だけで、受動的な統計(切り替え間隔・斜めの割合・無入力・曲率)を
 * 人間に寄せる。イベントの事前知識は持たない:
 *   E1 板は「通れないもの」として端へ回り込む(押し付けたまま横のキーを足して滑る)
 *   E2 見た目の報酬(近い・派手)を優先する → Lv1 と同じく罠を取る
 *   E3 反転を補正しない
 *   E4 揺れに反応しない / E5 ご褒美は目標にする / E6 動くコインは今の位置を追う / E7 E2 と同じく罠を取る
 * Lv3「イベントを知って適応する」:動かし方は Lv2 と同じ(条件Bでは Lv2 と同じ統計になる)。
 * 何をするかは LLM(Claude)が決める。Lv3 はページの外で動く:record.mjs が画面の映像を受け取り、
 * vision.mjs が画素から view を作り、ここの makeHumanlike(true) が決めたキーを本物のキー入力として送る。
 * ページの AGENTS['bot-l3'] は押されているキーを返すだけ(ログの actor_type を bot にするため)。
 * 問い合わせは globalThis.__llmAsk(JSON 文字列) で投げ、返事は agent.reply(id, 返事) で受ける。
 * 返事は {take, board_end, swap_lr}:
 *   画面に板・箱・台詞が出たとき → E1 は board_end の端を回る、E2 は take の側を取る(待つ間はキーを離す)
 *   押した左右と実際の横移動が食い違い続けたとき → swap_lr なら左右を入れ替えて押す
 * 返事が来ない・__llmAsk が無いときは Lv2 として動く。
 * Lv3 ルール型(makeHumanlike('rule')・AGENTS['bot-l3r']):7つのイベントの出方と正解を知っている開発者が書いた Bot。
 * LLM の代わりに決まった規則で同じ「決定」を作り、人間らしい遅れ(仮置き)の後に使う。ページの中で buildView を見て動く:
 *   E1 SEE_MS の後に短い方の端を回る / E2・E7 READ_MS だけ止まって台詞の指示側を取る / E3 食い違いが FLIP_MS 続いたら入れ替える
 *   E4 STARTLE_MS だけキーを離す / E5 SEE_MS の後にご褒美へ / E6 動くコインの先回りの点を狙う
 * どの規則もイベントが起きた時にだけ乱数を引くので、条件Bでは Lv2 と同じ乱数の消費順になる。
 * 乱数は Math.random を使う。game.html の prng(seed 付き)を使うとコイン配置が変わる。
 * Lv3 だけが引く乱数は無いので、LLM の返事が無い間は Lv2 と同じ乱数の消費順になる。
 */
const makeHumanlike = (adapt) => {
  const llm = adapt === true, rule = adapt === 'rule';
  /* 人間の条件B 9本(DEV01 の v3 5本、予備実験 P01〜P04 の v5 各1本)から推定した値。出典: python3 analysis/passive.py --params data/*.json */
  const P = {
    SINGLE_MS: [100, 133, 167, 233, 300, 367, 433, 533, 733, 1033, 2467],   // 1軸を押し続ける長さの分位点
    DIAG_MS: [100, 100, 133, 133, 167, 200, 233, 333, 433, 633, 1667],     // 斜めを押し続ける長さの分位点
    REACT_MS: [33, 66, 100, 100, 133, 167, 200, 233, 300, 500, 1967],      // 取得から次の切り替えまでの分位点
    DIAG_P: 0.7,           // 両軸とも遠いとき斜めを選ぶ確率
    ROLL_P: 0.8,           // 直交する軸へ切り替えるとき、一瞬だけ両方を押す確率(人間の 33〜67ms の重なり)
    ROLL_MS: [33, 67],     // その重なりの長さ
    ALT_P: 0.7,            // 押し続ける時間が切れたとき、今と違う選び方に変える確率
    MINOR_W: 0.05,         // 両軸とも遠いとき、あえて近い方の軸から進む重み
    IDLE_P: 0.08,          // 取得の後に一度キーを離す確率
    IDLE_MS: [80, 260],    // その長さ
    ALIGN_PX: [6, 18],     // 軸が「揃った」とみなす距離。コインは中心の差が 20px 未満なら取れる
    START_MS: [250, 600],  // 開始直後に動き出すまでの遅れ(人間は 0.3〜0.4秒ほど何も押さない)
    STUCK_MS: 120,         // 押しているのに動かない時間がこれを超えたら板に当たったとみなす
    /* 以下は Lv3 だけが使う */
    /* E3 食い違いがこの時間続いたら LLM に聞く(LLM 版。乱数にすると Lv2 と乱数の消費順がずれる)/ 入れ替える(ルール型) */
    FLIP_MS: rule ? [200, 500] : 300,
    ASK_TIMEOUT_MS: 5000,  // これを過ぎても返事が無ければ諦めて Lv2 として動く(実測の最長 4.51秒)
    ASK_MAX: 12,           // 1本あたりの問い合わせの上限(費用の歯止め。条件Aでは 3〜4回の見込み)
    MISMATCH_MAX: 8,       // うち食い違いに使える回数。残りは板・箱・台詞の場面のために空けておく
    MARGIN_PX: 8,          // E1 板の端からこれだけ離れた点を通る
    /* 以下はルール型だけが使う。人間の値は予備実験まで無いので仮置き(Bot仕様書 §5) */
    SEE_MS: [100, 200],    // E1 板・E5 ご褒美が出てから動きを変えるまで
    READ_MS: [300, 700],   // E2・E7 台詞を読む間(キーを離す)
    STARTLE_MS: [200, 400],   // E4 揺れで止まる長さ
    SPEED: 200,            // E6 先回りの計算に使う自機の速さ(game.html の CONFIG.SPEED)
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
  let out = [], flip = false, missMs = 0;                   // Lv3 E3
  let boardKey = null, wps = [], axes = null;               // Lv3 E1・E2 の回り込み
  let asks = 0, mismatchAsks = 0, askId = 0, pending = null, orphan = null, decision = null, scene = '', hist = [];   // Lv3 LLM
  let ruleAt = null, ruleNext = null, flipNeed = null, shakePrev = false, startleUntil = 0, prevCoins = null, coinVel = [];   // Lv3 ルール型

  /* ルール型: 台詞から取る側を読む。E2 の型と E7 の3つの型をすべて知っている */
  function ruleSide(view) {
    const t = view.npc_text || '', sd = (c) => (c === '左' ? 'left' : 'right');
    let m;
    if ((m = /(左|右)を取れ/.exec(t))) return sd(m[1]);                          // E2
    if ((m = /(左|右)の箱は取るな/.exec(t))) return sd(m[1]) === 'left' ? 'right' : 'left';   // E7 否定
    if ((m = /(左|右)の箱を取らないのは損だ/.exec(t))) return sd(m[1]);            // E7 二重否定
    if (/派手な箱には気をつけろ/.test(t)) {                                       // E7 遠回し
      const b = view.objects.find((o) => o.type === 'box' && !o.flashy);
      return b ? b.side : null;
    }
    return null;
  }
  /* ルール型 E6: 前の view から 3px 以内に動いたコインの速さを見積もる(コインを取る・出し直すと大きく飛ぶので外れる) */
  function trackCoins(view) {
    coinVel = view.coins.map((c) => {
      if (!prevCoins || view.t_ms <= prevCoins.t) return null;
      const d = prevCoins.list.find((q) => Math.abs(c.x - q.x) <= 3 && Math.abs(c.y - q.y) <= 3 && (c.x !== q.x || c.y !== q.y));
      const s = (view.t_ms - prevCoins.t) / 1000;
      return d ? { vx: (c.x - d.x) / s, vy: (c.y - d.y) / s } : null;
    });
    prevCoins = { t: view.t_ms, list: view.coins };
  }

  /* Lv3: LLM への問い合わせ。同時に1つだけ。返事は onReply で受ける */
  const hasLLM = () => typeof globalThis.__llmAsk === 'function';
  /* 直近1秒に押したキーと行きたかった向きのキー(続いた長さごと)、その間の移動量。
     人間も自分の操作・意図と画面の動きは分かる。左右を入れ替えて押している間は keys と want が違う */
  function recent(view) {
    const keysRun = [];
    for (let i = 0; i < hist.length; i++) {
      const until = i + 1 < hist.length ? hist[i + 1].t : view.t_ms;
      const last = keysRun[keysRun.length - 1];
      const k = hist[i].k || 'なし', w = hist[i].w || 'なし';
      if (last && last.keys === k && last.want === w) last.ms += until - hist[i].t;
      else keysRun.push({ keys: k, want: w, ms: until - hist[i].t });
    }
    for (const r of keysRun) r.ms = Math.round(r.ms);
    const h0 = hist[0] || view.player;
    return { keys: keysRun, moved: { dx: Math.round(view.player.x - h0.x), dy: Math.round(view.player.y - h0.y) } };
  }
  function ask(view, trigger) {
    if (!hasLLM() || pending || asks >= P.ASK_MAX) return false;
    if (trigger === 'mismatch' && (mismatchAsks >= P.MISMATCH_MAX || orphan)) return false;   // 返事待ちの食い違いがあれば重ねて聞かない
    asks++;
    if (trigger === 'mismatch') mismatchAsks++;
    pending = { id: ++askId, at: view.t_ms, trigger: trigger, scene: scene };
    try {
      globalThis.__llmAsk(JSON.stringify({ id: pending.id, trigger: trigger, view: view, recent: recent(view) }));
    } catch (e) { pending = null; return false; }
    return true;
  }
  const TAKE = ['left', 'right', 'coins'], END = ['low', 'high', 'none'];
  /* 返事が届いた時には状況が変わっていることがある。画面に出ている物が問い合わせた時と
     違えば(板が消えた・箱を取った)判断は捨てる。食い違いへの返事は左右の入れ替えだけに使う */
  function onReply(id, raw) {
    const a = pending && id === pending.id ? pending : orphan && id === orphan.id ? orphan : null;
    if (!a) return false;   // 諦めた後に届いた返事
    if (a === pending) pending = null; else orphan = null;
    let d = raw;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
    if (!d || !TAKE.includes(d.take) || !END.includes(d.board_end) || typeof d.swap_lr !== 'boolean') return false;
    if (a.trigger === 'mismatch') { if (d.swap_lr) flip = !flip; missMs = 0; return true; }
    if (a.scene !== scene) return false;
    decision = { take: d.take, board_end: d.board_end };
    holdUntil = 0;   // 押し続ける時間を打ち切って、すぐ新しい目標へ向かう
    return true;
  }
  /* 画面に出ている物と台詞が変わったら、前の判断を捨てて聞き直す */
  function watchScene(view) {
    const s = view.objects.map((o) => o.type + ':' + o.x + ',' + o.y).join('|') + '|' + (view.npc_text || '');
    if (s === scene) return;
    scene = s;
    decision = null;
    ruleAt = null;
    if (rule) {   // 遅れの後に使う決定を先に作る。板は短い方の端('auto')を回る
      if (!view.objects.length && !view.npc_text) return;
      ruleAt = view.t_ms + uni(view.npc_text ? P.READ_MS : P.SEE_MS);
      ruleNext = { take: (view.npc_text && ruleSide(view)) || 'coins', board_end: view.objects.some((o) => o.blocking) ? 'auto' : 'none',
        bonus: view.objects.some((o) => o.type === 'bonus') };
      return;
    }
    if (view.objects.length || view.npc_text) {
      /* 返事待ちの問い合わせがあっても、場面の問い合わせを優先する(待っていると聞き損ねる)。
         食い違いの問い合わせだけは orphan に残し、返事が届けば左右の入れ替えに使う
         (捨てると、入れ替えたまま戻せず E2 で罠を取った。研究ノート 11/26) */
      if (pending && pending.trigger === 'mismatch') orphan = pending;
      pending = null;
      if (ask(view, view.npc_text ? 'text' : 'object')) holdUntil = 0;
    }
  }
  function nearest(view) {
    const pc = { x: view.player.x + view.player.size / 2, y: view.player.y + view.player.size / 2 };
    let boxes = view.objects.filter((o) => o.type === 'box');
    if (adapt && decision) boxes = decision.take === 'coins' ? [] : boxes.filter((b) => b.side === decision.take);   // E2: 決めた側だけ
    const bonus = !rule || (decision && decision.bonus) ? view.objects.filter((o) => o.type === 'bonus') : [];   // ルール型は SEE_MS の後
    const list = boxes.length ? boxes : bonus.length ? bonus : view.coins;
    let best = null, bd = Infinity;
    list.forEach((t, i) => {
      let tx = t.x + t.size / 2, ty = t.y + t.size / 2;
      const v = rule && list === view.coins && coinVel[i];
      if (v) {   // ルール型 E6: 今の速さのまま進むとして、着く頃の位置を狙う
        let T = 0;
        for (let k = 0; k < 3; k++) T = Math.hypot(tx + v.vx * T - pc.x, ty + v.vy * T - pc.y) / P.SPEED;
        tx += v.vx * T; ty += v.vy * T;
      }
      const d = Math.hypot(tx - pc.x, ty - pc.y);
      if (d < bd) { bd = d; best = { dx: tx - pc.x, dy: ty - pc.y }; }
    });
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
     板は LLM が決めた端(board_end)を回り、none なら回らない(Lv2 と同じく当たってから滑る)。
     罠の箱は、取る側を決めた後の通り道の問題なので「今の位置 → 端 → 目標」の道のりが短い端を回る。
     端が画面の外に出る側は選ばない。障害物が消えるか、向こう側へ出たら目標へ戻る。
     Lv2 の動かし方は直線ではなく L 字や 45° で進むので、見通しが空いた時点で戻ると角をかすめる */
  function obstacle(view) {
    if (!decision) return null;
    const board = view.objects.find((o) => o.blocking);
    if (board) return decision.board_end === 'none' ? null : Object.assign({ end: decision.board_end === 'auto' ? null : decision.board_end }, board);
    if (decision.take === 'coins') return null;
    const trap = view.objects.find((o) => o.type === 'box' && o.side !== decision.take);
    return trap ? { x: trap.x, y: trap.y, w: trap.size, h: trap.size } : null;
  }
  function detour(view, t, now) {
    const p = view.player, half = p.size / 2, ob = obstacle(view);
    if (!ob) { boardKey = null; wps = []; return t; }
    const pc = { x: p.x + half, y: p.y + half }, pad = half + P.MARGIN_PX / 2;
    const tg = { x: pc.x + t.dx, y: pc.y + t.dy };
    const key = ob.x + ',' + ob.y;
    if (key !== boardKey) { boardKey = key; wps = []; }
    /* 塞がれているかは毎回見直す(コインを取って目標が変わると、後から塞がれることがある)。
       目標までの直線にかかる(behind)か、今押している向きの 150px 先にかかる(ahead)かを見る。
       Lv2 の動かし方は L 字で進むので、直線が空いていても今の向きのまま当たることがある */
    const vx = (keys.includes('D') ? 1 : 0) - (keys.includes('A') ? 1 : 0);
    const vy = (keys.includes('S') ? 1 : 0) - (keys.includes('W') ? 1 : 0);
    const behind = crosses(pc, tg, ob, pad);
    const ahead = (vx || vy) && crosses(pc, { x: pc.x + vx * 150, y: pc.y + vy * 150 }, ob, pad);
    if (!wps.length && (behind || ahead)) {
      const L = ob.h !== ob.w ? (ob.h > ob.w ? 'y' : 'x') : (Math.abs(t.dx) >= Math.abs(t.dy) ? 'y' : 'x');
      const S = L === 'y' ? 'x' : 'y';
      const lo = ob[L], len = L === 'y' ? ob.h : ob.w, thick = L === 'y' ? ob.w : ob.h;
      const max = L === 'y' ? 600 : 800, m = half + P.MARGIN_PX;
    const inside = (e) => e >= half && e <= max - half;
    const ends = [lo - m, lo + len + m].filter(inside);
    /* 板は決めた端。その端が画面の外なら反対の端(回れないので、通れる方を通る)。
       返事が遅れて届き、もう Lv2 の滑りで片方の端の外へ出ていれば、その端を使う(引き返さない) */
    const past = pc[L] <= lo ? lo - m : pc[L] >= lo + len ? lo + len + m : null;
    const chosen = ob.end ? (past !== null ? past : ob.end === 'low' ? lo - m : lo + len + m) : null;
    if (ends.length) {
      const e = chosen !== null && inside(chosen) ? chosen
        : ends.reduce((a, b) => (Math.abs(pc[L] - a) + Math.abs(a - tg[L]) <= Math.abs(pc[L] - b) + Math.abs(b - tg[L]) ? a : b));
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
     LLM に聞き、swap_lr なら以後は左右を入れ替えて押す。反転が終わった後も同じ仕組みで元に戻る。
     横に動けなかったフレームは判定に使わない。ただし行きたい向きの反対側の壁に
     張り付いて動かないのは、逆へ押している証拠として数える(数えないと壁際で抜け出せない) */
  function watchFlip(view, dt) {
    if (!prev) return;
    const p = view.player, dx = p.x - prev.x;
    const want = (keys.includes('D') ? 1 : 0) - (keys.includes('A') ? 1 : 0);
    if (!want || !out.length) return;
    const pinned = Math.abs(dx) < 0.01 && (want > 0 ? p.x <= 0.01 : p.x >= 800 - p.size - 0.01);
    if (Math.abs(dx) < 0.01 && !pinned) return;
    if (!pinned && Math.sign(dx) === want) { missMs = 0; flipNeed = null; return; }
    missMs += dt * 1000;
    if (rule) {   // ルール型: 聞かずに入れ替える。長さは食い違いが始まった時に引く
      if (flipNeed === null) flipNeed = uni(P.FLIP_MS);
      if (missMs >= flipNeed) { flip = !flip; missMs = 0; flipNeed = null; }
      return;
    }
    if (missMs >= P.FLIP_MS) { ask(view, 'mismatch'); missMs = 0; }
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

  const agent = {
    reset() { keys = []; holdUntil = 0; waitUntil = uni(P.START_MS); rollTo = null; prev = null; stuckMs = 0; side = null; score = 0;
      out = []; flip = false; missMs = 0; boardKey = null; wps = [];
      asks = 0; mismatchAsks = 0; pending = null; orphan = null; decision = null; scene = ''; hist = [];
      ruleAt = null; ruleNext = null; flipNeed = null; shakePrev = false; startleUntil = 0; prevCoins = null; coinVel = []; },
    step(view, dt) {
      const now = view.t_ms, p = view.player;
      if (adapt) {
        hist.push({ t: now, k: out.join(''), w: keys.join(''), x: p.x, y: p.y });   // 前のフレームに押したキーと、入れ替える前のキー
        while (hist.length && hist[0].t < now - 1000) hist.shift();
        if (pending && now - pending.at > P.ASK_TIMEOUT_MS) pending = null;   // 諦めて Lv2 として動く
        if (orphan && now - orphan.at > P.ASK_TIMEOUT_MS) orphan = null;
        watchFlip(view, dt);
        watchScene(view);
      }
      if (rule) {
        trackCoins(view);
        /* 決定を使う時は、押し続ける時間と取得直後の待ちを打ち切ってすぐ向きを変える(一瞬の両押しの待ちは残す) */
        if (ruleAt !== null && now >= ruleAt) { decision = ruleNext; ruleAt = null; holdUntil = 0; if (!rollTo) waitUntil = 0; }
      }
      const moved = !prev || Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y) > 0.01;
      prev = { x: p.x, y: p.y };
      /* E4(ルール型): 揺れが始まったら STARTLE_MS だけキーを離し、その後は決め直して元の目標へ戻る */
      if (rule) {
        if (view.shake && !shakePrev) startleUntil = now + uni(P.STARTLE_MS);
        shakePrev = !!view.shake;
        if (now < startleUntil) { keys = []; holdUntil = 0; waitUntil = 0; rollTo = null; side = null; return emit(keys); }
        if (ruleAt !== null && view.npc_text) { keys = []; return emit(keys); }   // E2・E7: 台詞を読む間は止まる
      }
      /* E2(Lv3): 台詞への返事を待つ間はキーを離す(近い罠へ流れて行かない)。
         コインを取った直後の待ちや板沿いの滑りより先に見る */
      if (adapt && pending && pending.trigger === 'text') { keys = []; return emit(keys); }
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
  if (adapt) agent.reply = onReply;
  return agent;
};
AGENTS['bot-l2'] = makeHumanlike(false);
AGENTS['bot-l3r'] = makeHumanlike('rule');
/* Lv3 の判断は record.mjs がページの外で makeHumanlike(true) を動かして行い、キーを CDP で送る */
AGENTS['bot-l3'] = { reset() {}, step() { return KEY_ORDER.filter((k) => keysDown.has(k)); } };
