// pipeline-gates 测试 —— 纯 node，无框架。运行：node scripts/pipeline-gates.test.js
//
// 覆盖 2026-07-28 复查修掉的三个入库缺陷。每段都带「判别力」断言：把旧实现
// 精确复刻一份，断言「旧的漏 ∧ 新的接住」——若有人把修复回退，右半立刻转红。
//
//   1. normalizeTitle 的 ' | 刊名' 尾巴：旧的 40 字符上限放走了长刊名
//   2. journal 字段：非 PubMed 的 roster 刊只有 source 短名，journal 一直是空
//   3. repairMissingFields：模型漏 summary/titleZh/summaryZh 时重填，兜不住就丢

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  normalizeTitle,
  ROSTER_JOURNAL_BY_NAME,
  repairMissingFields,
  isJunkItem,
  isJunkUrl,
  isBelowFloor,
  SCORE_FLOOR,
  RAW_TEXT_MAX,
  isReasonSlop,
  isReasonIncomplete,
  dateFromUrlPath,
  dateFromArticlePage,
  dateFromPubmedId,
  pmidFromUrl,
  verifyExaDates,
  searchExa,
  SCRAPE_BURST_MAX,
} = require('./news-refresh');

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  ✓', msg); passed++; };

// 旧实现的精确复刻 —— 仅用于证明本测试有判别力。
const legacyPipeStrip = (t) => {
  const pi = t.lastIndexOf(' | ');
  if (pi >= 20 && t.slice(pi + 3).trim().length <= 40) return t.slice(0, pi).trim();
  return t;
};

// 2026-07-28 线上 news.json 里真实带尾巴的 8 行，取其两种刊名（各 46 / 47 字符）。
const LIVE_JNER = 'Bypass neural interfaces for paralysis: clinical translation, challenges and future directions | Journal of NeuroEngineering and Rehabilitation';
const LIVE_BMC = 'Outcome indicators and effectiveness of nutrition education for athletes: a systematic review | BMC Sports Science, Medicine and Rehabilitation';

async function run() {
  console.log('A. normalizeTitle：刊名尾巴');
  {
    ok(!normalizeTitle(LIVE_JNER, { source: 'J NeuroEng Rehabil' }).includes(' | '),
      '剥掉 46 字符刊名尾（Journal of NeuroEngineering and Rehabilitation）');
    ok(!normalizeTitle(LIVE_BMC, { source: 'BMC Sports Sci Med Rehabil' }).includes(' | '),
      '剥掉 47 字符刊名尾（BMC Sports Science, Medicine and Rehabilitation）');
    ok(!normalizeTitle('ASM (Ambulatory Specialty Model) Frequently Asked Questions | CMS', { source: 'CMS' }).includes(' | '),
      '短尾巴（| CMS）仍然剥掉——不是回归');
  }

  console.log('B. 判别力（成对）：同一条真实脏标题，旧 40 上限留脏 ∧ 新的洗净');
  {
    for (const [label, raw, meta] of [
      ['J NeuroEng Rehabil', LIVE_JNER, { source: 'J NeuroEng Rehabil' }],
      ['BMC Sports Sci Med Rehabil', LIVE_BMC, { source: 'BMC Sports Sci Med Rehabil' }],
    ]) {
      ok(legacyPipeStrip(raw).includes(' | ') && !normalizeTitle(raw, meta).includes(' | '),
        `${label}：legacy 留脏 ∧ 新洗净`);
    }
  }

  console.log('C. 过剥防线：真实标题里的长尾巴不该被吃掉');
  {
    // 尾巴既不是 roster 名、又超过 70 字符 —— 必须原样保留。
    const longTail = 'Effect of dry needling on shoulder pain | a chapter-length discussion of methodological heterogeneity across the included trials';
    ok(normalizeTitle(longTail, { source: 'PubMed' }) === longTail,
      '非刊名的超长尾巴保持不动（不过剥）');
    ok(normalizeTitle('A | B', { source: 'PubMed' }) === 'A | B',
      'pi < 20 的短标题不动');
  }

  console.log('C2. 堆叠尾巴 / 前缀式出版商 / 纯 chrome 落地页');
  {
    // 抓取会把两层尾巴叠在一起（archive 里 5 行）——要一路剥干净。
    const stacked = 'Associations between nutritional risk indices and fall history in older adults: a retrospective cross-sectional study | BMC Geriatrics | Springer Nature Link';
    ok(!normalizeTitle(stacked, { source: 'BMC Geriatrics' }).includes(' | '),
      '堆叠的两层尾巴一次剥净（| BMC Geriatrics | Springer Nature Link）');

    // 镜像情形：出版商在前缀，真标题在右边。
    const prefixed = 'Frontiers | Spinal cord stimulation to manage autonomic dysfunction after spinal cord injury: a systematic review';
    ok(normalizeTitle(prefixed, { source: 'frontiersin.org' })
      === 'Spinal cord stimulation to manage autonomic dysfunction after spinal cord injury: a systematic review',
      '前缀式出版商（Frontiers | …）保留右边的真标题');
    ok(normalizeTitle('Knee OA | a 12-month randomised controlled trial of loaded exercise', { source: 'PubMed' })
      === 'Knee OA | a 12-month randomised controlled trial of loaded exercise',
      '左边不是已知出版商 → 不动（前缀规则不误伤）');

    // 整条标题只剩出版商/刊名 = 落地页，不是文章。
    ok(isJunkItem({ title: 'Sports Medicine | Springer Nature Link', source: 'Sports Medicine' }),
      '纯 chrome 标题判为 junk（刊主页而非论文）');
    ok(!isJunkItem({ title: 'Sports Medicine | a scoping review of load management', source: 'Sports Medicine' }),
      '带真内容的同源标题不判 junk（不误杀）');
  }

  console.log('D. journal 回落：roster 短名 → 真实刊名');
  {
    const expect = {
      'J NeuroEng Rehabil': 'Journal of NeuroEngineering and Rehabilitation',
      'BMC Geriatrics': 'BMC Geriatrics',
      'BMC Sports Sci Med Rehabil': 'BMC Sports Science, Medicine and Rehabilitation',
      'BMC Musculoskelet Disord': 'BMC Musculoskeletal Disorders',
    };
    for (const [short, full] of Object.entries(expect)) {
      ok(ROSTER_JOURNAL_BY_NAME.get(short) === full, `${short} → ${full}`);
    }
    ok(!ROSTER_JOURNAL_BY_NAME.has('CMS') && !ROSTER_JOURNAL_BY_NAME.has('APTA'),
      '监管机构 / 协会（kind ≠ journal）不给 journal 徽章');
  }

  console.log('E. repairMissingFields：重填 ∧ 兜不住就丢');
  {
    const items = [
      { index: 0, title: 'Early mobilisation after stroke', text: 'RCT of 240 patients…' },
      { index: 1, title: 'ASM FAQ', text: '# ASM\n\nPayment\n\n- General - Eligibility' },
    ];
    // stub 只补得回第 0 条；第 1 条（原始抓取残渣）返回空串 = 读不出内容。
    // 2026-08-31 起必填清单含 curatedReason/-En（S 段），夹具同步补 En。
    const stub = async () => JSON.stringify([
      { index: 0, summary: 'Early mobilisation improved 90-day mRS.', titleZh: '卒中后早期活动', summaryZh: '早期活动改善 90 天 mRS。', curatedReasonEn: 'Early mobilisation is safe to adopt.' },
      { index: 1, summary: '', titleZh: '', summaryZh: '', curatedReason: '', curatedReasonEn: '' },
    ]);
    const curated = [
      { index: 0, curatedScore: 80, curatedReason: '早期活动可以放心做' },
      { index: 1, curatedScore: 75, curatedReason: 'CMS 发布了 ASM 的 FAQ' },
    ];
    const out = await repairMissingFields(curated, items, stub);
    ok(out.length === 1 && out[0].index === 0, '补得回的留下、补不回的丢弃（2 → 1）');
    ok(out[0].summaryZh === '早期活动改善 90 天 mRS。', '重填写进了 summaryZh');
    ok(out[0].curatedReasonEn === 'Early mobilisation is safe to adopt.', '缺失的 curatedReasonEn 也被重填（2026-08-31 起必填）');

    // 全齐的输入必须原样返回，且一次 LLM 都不调用（省钱 + 幂等）。
    let called = 0;
    const complete = [{ index: 0, summary: 'x', titleZh: '中', summaryZh: '中文', curatedReason: '中文 take', curatedReasonEn: 'English take' }];
    const same = await repairMissingFields(complete, items, async () => { called++; return '[]'; });
    ok(same.length === 1 && called === 0, '字段齐全时直接返回，不调用 LLM');
  }

  console.log('F. 落库不变量：roster 期刊源的条目必须带 journal');
  {
    // 为什么 D 段不够：D 只证明「映射表本身是对的」。2026-08-02 的教训恰恰是
    // 表是对的、回落代码也写好了、注释还很详尽 —— 但那次修复从没提交，CI 跑的
    // HEAD 里 ROSTER_JOURNAL_BY_NAME 出现 0 次，于是 cron 连灌五天空 journal，
    // 实时 news.json 29/75 受影响，而 D 段一路全绿。单元断言看不见「写了没上线」。
    //
    // 所以这里改为对产物下断言。代价是有约一天的检测延迟（回退后要等下一次 cron
    // 重建 news.json 才转红），换来的是能抓住整类「逻辑正确但没生效」的故障：
    // 修复被回退、修复没上线、新增期刊源忘了配 journalName。
    //
    // 影响面不止 IF 徽章：单刊上限的计数键是 journal || source，journal 一空就
    // 退化成短名，同一本刊裂成两个桶（当时 BJSM 全名×48 + BJSM×24，共 12 本刊
    // 绕过上限）。所以这条断言守的是选稿层，不是装饰层。
    //
    // 作用域开关（SKIP_ARTIFACT_ASSERTS）：这条断言的对象是 news.json 的数据状态，
    // 与「前端构建对不对」无关。build-app.yml 由 jsx/css 改动触发，让它因为一个数据
    // 问题而拒绝构建，会挡住与该问题无关的前端改动 —— 包括可能正是用来修这个问题的
    // 那次前端改动。门禁只该拦它所在那条路上的风险，所以 build-app 走 `npm run
    // test:code` 跳过这半条。cron 走 `npm test`，照跑不误。
    //
    // 拆法刻意是「默认包含、显式排除」：新写的断言自动进 npm test 并被所有 cron 消费，
    // 只有像本段这样明确依赖产物的才手动挂开关。反过来做（默认排除）会立刻重现
    // 「写好了没接上」那类故障。
    const NEWS = path.join(__dirname, '..', 'news.json');
    if (process.env.SKIP_ARTIFACT_ASSERTS) {
      console.log('  ⊘ SKIP_ARTIFACT_ASSERTS=1 —— 跳过 news.json 产物断言（下面 sources.json 那条照跑）');
    } else if (!fs.existsSync(NEWS)) {
      console.log('  ⊘ news.json 不存在（fresh clone），跳过产物断言');
    } else {
      const items = JSON.parse(fs.readFileSync(NEWS, 'utf8')).items || [];
      const leaked = items.filter((i) => !i.journal && ROSTER_JOURNAL_BY_NAME.has(i.source));
      const who = [...new Set(leaked.map((i) => i.source))].slice(0, 6).join(', ');
      ok(leaked.length === 0,
        `news.json ${items.length} 条里没有「roster 刊源却缺 journal」的条目`
        + (leaked.length ? ` —— 漏 ${leaked.length} 条：${who}（回落是不是又没上线？）` : ''));
    }

    // 零延迟的那一半：新增期刊源忘了配 journalName，短名就永远回落不到全名。
    // 这条在提交当下就会红，不用等 cron。
    const SOURCES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sources.json'), 'utf8'));
    const noName = SOURCES.filter((s) => s.kind === 'journal' && !s.journalName).map((s) => s.name);
    ok(noName.length === 0,
      `sources.json 里每个 kind=journal 的源都配了 journalName（共 ${SOURCES.filter((s) => s.kind === 'journal').length} 个）`
      + (noName.length ? ` —— 缺：${noName.join(', ')}` : ''));

    // 同名条目 = 信源墙双卡 + matchSource 归属看运气。多 URL 族（BMC 在
    // biomedcentral 和 link.springer 双住址）用 domains 别名数组表达，不开第二条
    // （BMC Musculoskelet Disord 曾双条目双卡，2026-08-11 合并）。
    const dupNames = Object.entries(SOURCES.reduce((m, s) => ((m[s.name] = (m[s.name] || 0) + 1), m), {}))
      .filter(([, n]) => n > 1).map(([k, n]) => `${k}×${n}`);
    ok(dupNames.length === 0,
      `sources.json 无同名条目（共 ${SOURCES.length} 条）` + (dupNames.length ? ` —— ${dupNames.join(', ')}` : ''));
  }

  // --------------------------------------------------------------------------
  console.log('\nG. 周报告警：只报直接证据，不从总量推断（2026-08-10 审计）');
  {
    // 背景：旧的「入库总量环比下降 → 核对抓取链路」在前 8 期响了 4 次（W26 65→47、
    // W28 147→143、W29 143→101、W32 112→58），4 次全是误报。W28 那次是 -2.7%——
    // 这条规则根本没有阈值。周总量是尖峰序列，从它推断故障必然狼来了；而狼来了的
    // 提示会训练人跳过整个「给本周的提示」段落，等于把周报的行动力清零。
    //
    // 下面每条都按本文件的惯例带判别力：把旧规则精确复刻，断言「旧的误报 ∧ 新的沉默」，
    // 以及「真故障来时新的照样响」。有人把哪条改回按总量判断，右半立刻转红。
    const { silentSources, sourceShifts, categoryBaseline, dailyCounts } = require('./weekly-brief');

    const DAY = 864e5;
    const END = Date.parse('2026-08-10T00:00:00+08:00');
    const at = (daysAgo, extra = {}) => ({ id: `x${Math.random()}`, firstSeen: new Date(END - daysAgo * DAY).toISOString(), ...extra });
    const legacyTotalAlarm = (curTotal, prevTotal) => curTotal < prevTotal; // 旧规则原样

    // G1. W32 实况：112→58，但逐日 8/8/10/7/13/5/7，没有一天断供。
    const w32Daily = [8, 8, 10, 7, 13, 5, 7];
    const w32Items = w32Daily.flatMap((n, i) => Array.from({ length: n }, () => at(7 - i, { source: 'PubMed' })));
    const zeroDays = dailyCounts(w32Items, END - 7 * DAY, END, 'firstSeen').filter((d) => d.n === 0);
    ok(legacyTotalAlarm(58, 112) && zeroDays.length === 0,
      'W32：旧的总量规则会报警 ∧ 新的逐日探针沉默（7 天全有产出，-48% 只是上周三个爆发日的假象）');

    // G2. 静默源要按各源自己的节奏判：PubMed 90 天 54 个产出日、AHPRA 只有 4 天、
    //     最长间隔 35 天。固定天数阈值在这两者之间无解，只能自校准。
    const regular = Array.from({ length: 21 }, (_, i) => at(20 + i * 3, { source: '规律源' })); // 每 3 天一次，停了 20 天
    const batchy = [...Array.from({ length: 12 }, () => at(30, { source: '批量源' })), at(75, { source: '批量源' })]; // 只有 2 个产出日
    const retired = Array.from({ length: 21 }, (_, i) => at(20 + i * 3, { source: '已下线源' }));
    const enabled = new Set(['规律源', '批量源']); // 已下线源 不在 sources.json 里
    const silent = silentSources([...regular, ...batchy, ...retired], END, 'firstSeen', enabled);
    const names = silent.map((s) => s.source);
    ok(names.includes('规律源'), '静默探针：规律产出后停摆的源会响');
    ok(!names.includes('批量源'), '静默探针：天然批量的低频源不响（产出日太少，无节奏可比）');
    ok(!names.includes('已下线源'), '静默探针：已从 sources.json 摘除的源不响（下线是决定，不是故障）');

    // G2b（2026-09-06）：候选集 = 有自己抓取腿的源，不是整个 roster。
    //
    // 事故：BJSM 的 RSS 腿 08-17 断供，21 天无人知晓；同一次手工审计还翻出三段
    // 同类故障，全都没有任何检查报出来 ——
    //     Archives of PM&R  07-24→08-23（30 天，自愈）  唯一报出来的一次（W33）
    //     The Lancet        07-20→08-25（36 天，自愈）  漏（minDays）
    //     JOSPT             07-16→ 至今                漏（minDays）
    //     BJSM              08-17→ 至今                静默 20 天 vs 阈值 22，差 2 天
    //
    // 为什么阈值必须这么松：当时这条规则扫全部 56 个 roster 条目，其中 47 个**没有
    // 腿** —— 它们的 source 只是 PubMed 行上的刊名标签，「静默」= 本周 PubMed 没返回
    // 该刊，无处可查、无物可修；而规则给出的处方是「核对该源 feed」，那个 feed 根本
    // 不存在。这类不可行动的告警一多，gapFactor 只能往松了调，真故障就跟着漏过去。
    // 收敛到 9 个有腿的源之后，噪音在**结构上**不再进入候选集，阈值才有意义。
    const attribution = Array.from({ length: 21 }, (_, i) => at(20 + i * 3, { source: '刊名归属源' }));
    ok(!silentSources([...regular, ...attribution], END, 'firstSeen', new Set(['规律源', '批量源']))
        .some((s) => s.source === '刊名归属源'),
      '静默探针：没有抓取腿的刊名归属源不响（它的静默是 PubMed 产出波动，「核对 feed」无 feed 可核对）');

    // 上面那条只证明「不在候选集里就不响」。真正会被改回去的是**调用点**，所以静态
    // 锁住候选集的来源与推导方式（J 段手法）。
    const wbSrc = fs.readFileSync(path.join(__dirname, 'weekly-brief.js'), 'utf8');
    ok(/pipedSources[\s\S]{0,200}?s\.eutils[\s\S]{0,80}?s\.rss[\s\S]{0,80}?s\.scrape/.test(wbSrc),
      'G2c: pipedSources 由 eutils/rss/scrape 三种腿推导（漏掉任一种，那类源就会静默地退出监控）');
    ok(/silentSources\(allItems, win\.coveredEnd, axis, pipedSources\)/.test(wbSrc),
      'G2d: 静默探针的候选集是 pipedSources');
    ok(!/silentSources\([^)]*enabledSources/.test(wbSrc),
      'G2d 判别力：旧的 enabledSources 调用形态已不存在（换回去=重现 56 个候选的噪音）');

    // G2e：重复计数。W33 那期带着措辞完全正确的 Archives 提示，仍然被跳过 —— 同期
    // 另一条是刚刚吃掉两天日报的 gate H 事故，活着的故障压过安静的故障。首次出现和
    // 第四次出现今天读起来一模一样，这就是跳过的成本为零的原因。
    const reg = silentSources(regular, END, 'firstSeen', new Set(['规律源']))[0];
    ok(reg && reg.threshold === reg.maxGap * 2,
      'G2e: 行里带 threshold = 自身最长间隔 ×2（供提示推重复周数，避免 gapFactor 在两处各写一遍——见 2026-07-01 档位改一半的教训）');
    // 标定锚点（card-headline.test.js C 段手法）。2026-09-06 曾收紧到 ×1.5/≥6 天，
    // 同日退回：那次收紧的依据是逐日回放「3 个真故障抓到 3 个」，但手查 feed 发现
    // BJSM 根本不是故障——HTTP 200、16 条、全戳 08-16，feed 健康只是没换刊，7 天
    // 窗口如实丢弃。另两个（Archives / Lancet）当时没记录，无法回溯，是未知不是已知。
    // 依据塌了就退回。要再动这两个数，先读 silentSources 上方那段，尤其「先验标签，
    // 再拟合参数」那条。
    ok(reg.maxGap === 3 && reg.threshold === 6 && reg.quiet === 20,
      'G2f 标定锚点：×2 / ≥8 天（曾试 ×1.5/≥6，因把「上游没换刊」误判成故障而退回）');
    ok(!/gapFactor = 1\.5|minDays = 6/.test(wbSrc),
      'G2f 判别力：×1.5/≥6 的写法已不在（要改回去得先补上「feed 自己最新 pubDate」这个测量）');
    ok(/最新的 pubDate/.test(wbSrc) && !/抓取可能已失效，核对该源 feed/.test(wbSrc),
      'G2g: 提示给分辨动作而非断定原因（零入库有「上游没换刊」与「我们没收进来」两个成因，本函数分不开）');
    ok(/Math\.floor\(\(s\.quiet - s\.threshold\) \/ 7\)/.test(wbSrc) && /连续第 \$\{repeats \+ 1\} 周报告/.test(wbSrc),
      'G2e: 静默提示带「连续第 N 周报告」（由 quiet/threshold 推导，不落状态文件）');

    // G3. 2026-07-26 的 Springer 错标（W30 实数）：Sports Medicine 66/127 = 52%，
    //     上周 23/101 = 23%。旧规则看到同一个数字，处方却是「可补充其他来源平衡」——
    //     信号对、诊断错。占比阶跃能把它指出来。
    const springer = sourceShifts({ 'Sports Medicine': 66 }, { 'Sports Medicine': 23 }, 127, 101);
    ok(springer.some((s) => s.source === 'Sports Medicine' && s.kind === 'surge'),
      'W30 Springer 错标：占比 23%→52% 被判为结构跳变（旧规则只会说「来源集中」）');
    ok(sourceShifts({ PubMed: 66 }, { PubMed: 23 }, 127, 101).length === 0,
      'PubMed 豁免：它是管线不是刊，占比随其他源增减机械浮动，不该触发错标怀疑');

    // G4. 方向薄弱要跟自己比。W25–W32 的每周中位：神经 23、骨科 15.5 vs 儿科 3、心肺 3.5，
    //     所以跨方向均值线下永远压着小科——旧规则 8 期响 6 次、心肺一家占 5 次。
    const cats = ['neurological', 'pediatric'];
    const hist = [];
    for (let w = 1; w <= 8; w++) {
      const base = 1 + (w - 1) * 7;
      for (let i = 0; i < 23; i++) hist.push(at(base, { category: 'neurological' }));
      for (let i = 0; i < 3; i++) hist.push(at(base, { category: 'pediatric' }));
    }
    const baseline = categoryBaseline(hist, END, 'firstSeen', cats);
    const thisWeek = { neurological: 14, pediatric: 2 };
    const legacyMean = (14 + 2) / 2;
    const legacyWeak = cats.filter((c) => thisWeek[c] < Math.max(2, legacyMean * 0.5));
    const selfWeak = cats.filter((c) => baseline[c] >= 4 && thisWeek[c] < baseline[c] * 0.5);
    ok(legacyWeak.includes('pediatric') && !selfWeak.includes('pediatric'),
      '儿科 2 篇（自身中位 3）：旧的跨方向均值判它薄弱 ∧ 新的自身基线放行（它本来就小，不是本周反常）');
    ok(categoryBaseline(hist, END, 'firstSeen', cats).neurological === 23,
      '自身基线取该方向前 8 周中位（神经 = 23）');
  }

  // --------------------------------------------------------------------------
  console.log('\nH. 抓取腿日期不变量：publishedAt 来自原文，不来自时钟（2026-08-11 APTA 倒灌）');
  {
    // 背景：抓取腿曾用 publishedDate = 发现时间。8-10 APTA 列表页暴露 36 条从未
    // 入账的链接，13 条带着「今天」的伪日期过审、拿 75–85 分——最老的是 2025-11
    // 的旧文，被当成当日头条。根因是把「账本没见过」当成了「世界里是新的」。
    // 修复后：URL 路径 → 页面 meta，两者都拿不到就不进 feed，绝不编造。

    // H1（零延迟）：解析器契约 + 判别力。旧行为对任何 URL 都盖今天的章。
    ok(dateFromUrlPath('https://www.apta.org/article/2026/05/01/apta-opposes-x') === '2026-05-01T00:00:00.000Z',
      'URL 路径里的 /2026/05/01/ 解析为真实日期');
    ok(dateFromUrlPath('https://www.apta.org/article/some-dateless-slug') === null,
      '无日期 URL 返回 null——宁缺毋造，undatable 的链接只入账不进 feed');
    ok(dateFromUrlPath('https://x.org/2026/13/40/a') === null, '假日期段（13 月）不解析');
    const legacyStamp = () => new Date().toISOString(); // 旧行为原样：发现即日期
    ok(legacyStamp().slice(0, 10) !== '2026-05-01'
      && dateFromUrlPath('https://www.apta.org/article/2026/05/01/x').slice(0, 10) === '2026-05-01',
      '同一条 2026/05 旧文：旧的盖今天的章 ∧ 新的读出它自己的日期');

    // H2（产物，挂 SKIP_ARTIFACT_ASSERTS——同 F 段的理由与拆法）：单元断言证明
    // 解析器是对的，证不了「解析器在生产里被用了」。2026-08-02 空 journal 的教训
    // 同款：回退/没上线只有产物看得出来。
    if (process.env.SKIP_ARTIFACT_ASSERTS) {
      console.log('  ⊘ SKIP_ARTIFACT_ASSERTS=1 —— 跳过 news.json 产物断言');
    } else if (!fs.existsSync(path.join(__dirname, '..', 'news.json'))) {
      console.log('  ⊘ news.json 不存在（fresh clone），跳过产物断言');
    } else {
      const items = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'news.json'), 'utf8')).items || [];
      const roster = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sources.json'), 'utf8'));
      const scrapeSrc = new Set(roster.filter((s) => (s.scrape || []).length).map((s) => s.name));
      const dayOf = (s) => (s || '').slice(0, 10);
      // 伪造签名 = publishedAt 与 firstSeen 同日，而 sourceUrl 自带的日期揭穿它。
      // （只有 URL 能离线证伪；页面 meta 才能证伪的那部分归 fix-scrape-dates.js。）
      const lied = items.filter((i) => scrapeSrc.has(i.source) && i.publishedAt && i.firstSeen
        && dayOf(i.publishedAt) === dayOf(i.firstSeen)
        && (() => { const u = dateFromUrlPath(i.sourceUrl || ''); return u && Math.abs(new Date(u) - new Date(i.publishedAt)) > 864e5; })());
      const who = [...new Set(lied.map((i) => i.source))].slice(0, 4).join(', ');
      ok(lied.length === 0,
        `news.json 里没有「URL 日期揭穿 publishedAt=发现日」的抓取条目`
        + (lied.length ? ` —— ${lied.length} 条（${who}）：抓取腿是不是又在盖章了？跑 fix-scrape-dates.js 修数据` : ''));
      // 同日伪造洪峰：诚实的当日爆发（publishedAt 各不相同）不在此列，
      // 所以只数 publishedAt==firstSeen 的同源同日簇。事故当天 APTA|8-10 = 13。
      const clusters = {};
      items.forEach((i) => {
        if (!scrapeSrc.has(i.source) || !i.publishedAt || !i.firstSeen) return;
        if (dayOf(i.publishedAt) !== dayOf(i.firstSeen)) return;
        const k = `${i.source}|${dayOf(i.firstSeen)}`;
        clusters[k] = (clusters[k] || 0) + 1;
      });
      const floods = Object.entries(clusters).filter(([, n]) => n > SCRAPE_BURST_MAX);
      ok(floods.length === 0,
        `没有单源单日 >${SCRAPE_BURST_MAX} 条的「发现即日期」簇`
        + (floods.length ? ` —— ${floods.map(([k, n]) => `${k}×${n}`).join(', ')}` : ''));
    }
  }

  // --------------------------------------------------------------------------
  console.log('\nI. 检索腿日期不变量 + 非文章闸（2026-08-15 CMS Fee Schedules 上首条）');
  {
    // 背景：H 段只修了抓取腿。检索腿（Exa）同一个不变量没修——它是搜索索引，
    // publishedDate 是爬虫推断的值，对一个从来没有发布日期的常青页就等于「我们
    // 什么时候爬到它」，没推断出来时旧代码还会 `|| new Date().toISOString()`。
    // 两种形态都上过线：8 条 AHPRA 注册/投诉导航页盖着同一个毫秒级运行时间戳、
    // 70–75 分（2026-06-21），以及 CMS《Fee Schedules - General Information》
    // ——一个常年挂着的费率索引入口——85 分上首条（2026-08-14），与同月真正的
    // CY2027 医师收费标准拟议规则同分。分数在 practice 垂直失去了区分度。

    // I1（判别力）：回退检测。修复的全部要害是「没有时钟兜底」，而这一点只在
    // 源码里看得见——盖了章的条目和诚实的条目在产物里长得一模一样。
    ok(!/publishedDate:\s*r\.publishedDate\s*\|\|\s*new Date\(\)/.test(String(searchExa)),
      'searchExa 不再用时钟兜底 publishedDate（回退这行即红）');
    ok(/dateUnverified/.test(String(searchExa)),
      'Exa 结果标记 dateUnverified，交给 verifyExaDates 从原文重新取日期');

    // I1b：同一个时钟兜底在 PubMed 与 RSS 腿上也存在——本次修复第一版只改了 Exa，
    // 漏掉的 10 条 PubMed + 4 条 RSS 行在归档里以「同毫秒成对」的形态留了证据。
    // 这三处必须一起为空，所以断言全文件级别：抓取时段不得再出现时钟兜底。
    const SRC = fs.readFileSync(path.join(__dirname, 'news-refresh.js'), 'utf8');
    const ingestBlock = SRC.slice(0, SRC.indexOf('async function curateWithClaude'));
    ok(!/publishedDate\s*[:=][^;\n]*new Date\(\)\.toISOString\(\)/.test(ingestBlock),
      '三条抓取腿（Exa / PubMed / RSS）都不再用时钟兜底 publishedDate');

    // I1c：学术站的日期在 Highwire meta 里（PubMed / ScienceDirect / Springer），
    // 旧解析器不认，全都掉进 <time datetime> 兜底——那在这些站上是「最后更新」。
    // 用假 fetch 离线跑真函数，不打网络。
    const realFetch = global.fetch;
    const withHtml = async (html) => {
      global.fetch = async () => ({ ok: true, text: async () => html });
      try { return await dateFromArticlePage('https://x.test/a'); } finally { global.fetch = realFetch; }
    };
    ok((await withHtml('<meta name="citation_date" content="2026/07/14">') || '').slice(0, 10) === '2026-07-14',
      'citation_date（PubMed 形态）被解析');
    ok((await withHtml('<meta name="citation_publication_date" content="2026-06-25">') || '').slice(0, 10) === '2026-06-25',
      'citation_publication_date（Springer 形态）被解析');
    ok((await withHtml('<meta name="citation_date" content="2026-05-02"><time datetime="2026-08-15">x</time>') || '').slice(0, 10) === '2026-05-02',
      'citation_date 优先于 <time datetime>（后者在学术站是「最后更新」）');
    ok(await withHtml('<p>nothing</p>') === null, '页面无任何日期 meta → null，不猜');

    // I1d：PubMed 行的 URL 自带 PMID，走 E-utilities 拿 entrez date，
    // 与 fetchPubMed 入库时读的是同一个字段（同一把尺子量新旧数据）。
    ok(pmidFromUrl('https://pubmed.ncbi.nlm.nih.gov/42361357/') === '42361357', '从 URL 取出 PMID');
    ok(pmidFromUrl('https://www.cms.gov/newsroom/x') === null, '非 PubMed URL 不误判');
    const withXml = async (xml) => {
      global.fetch = async () => ({ ok: true, text: async () => xml });
      try { return await dateFromPubmedId('42361357'); } finally { global.fetch = realFetch; }
    };
    ok((await withXml('<PubMedPubDate PubStatus="pubmed"><Year>2026</Year><Month>6</Month><Day>26</Day></PubMedPubDate>') || '').slice(0, 10) === '2026-06-26',
      'efetch 的 PubMedPubDate[pubmed] 被解析为 entrez date');
    ok(await withXml('<PubmedArticle>no pubdate</PubmedArticle>') === null, 'efetch 没有该字段 → null');

    // I2：无法定日期 = 不是文章。127.0.0.1:1 立刻拒连 → 页面 meta 也拿不到。
    const undated = [{ url: 'http://127.0.0.1:1/medicare/payment/fee-schedules', title: 'Fee Schedules - General Information', publishedDate: '2026-08-13T17:42:29.287Z', dateUnverified: true }];
    ok((await verifyExaDates(undated)).length === 0,
      'URL 无日期 ∧ 页面 meta 取不到 → 丢弃（常青索引页不是文章，不是「旧文章」）');

    // I3：原文日期压过索引日期。Exa 说 8-13，URL 说 2026-05-01，以原文为准。
    const misdated = [{ url: 'https://www.apta.org/article/2026/05/01/x', title: 'x', publishedDate: '2026-08-13T17:42:29.287Z', dateUnverified: true }];
    const fixed = await verifyExaDates(misdated);
    ok(fixed.length === 1 && fixed[0].publishedDate.slice(0, 10) === '2026-05-01',
      '原文日期压过 Exa 索引日期（8-13 → 2026-05-01），且 dateUnverified 标记已清除');
    ok(!('dateUnverified' in fixed[0]), 'dateUnverified 不泄漏到策展与产物');

    // I4：其他三条腿自带权威日期（RSS pubDate / PubMed edat / 抓取腿已验），
    // 不打标记就不该被这一关碰到——否则每天多几十次无谓 GET。
    const rss = [{ url: 'https://example.org/no-date-in-path', publishedDate: '2026-08-01T00:00:00.000Z' }];
    ok((await verifyExaDates(rss)).length === 1, '未标记 dateUnverified 的条目原样通过，不触发额外请求');

    // I5（判别力）：旧 JUNK_URL 四条正则放走了报名页/征稿页。
    const legacyJunk = [/^careers?\./i, /\/(careers?|jobs?|vacancies)(\/|$)/i, /\/(login|signin|subscribe|cart|search)(\/|$)/i];
    const WEBINAR = 'https://www.webpt.com/webinars/why-healthcare-rcm-is-still-broken-and-what-comes-next';
    const CFP = 'https://onlinelibrary.wiley.com/page/journal/14712865/call-for-papers/si-2026-000965';
    ok(!legacyJunk.some((re) => re.test(new URL(WEBINAR).pathname)) && isJunkUrl(WEBINAR),
      'webinar 报名页：旧闸放走（75 分上线）∧ 新闸接住');
    ok(!legacyJunk.some((re) => re.test(new URL(CFP).pathname)) && isJunkUrl(CFP),
      '征稿启事页：旧闸放走（70 分上线）∧ 新闸接住');
    ok(!isJunkUrl('https://www.cms.gov/newsroom/fact-sheets/calendar-year-cy-2027-medicare-physician-fee-schedule-proposed-rule'),
      '真正的 CY2027 收费标准拟议规则不受影响——闸拦的是形态，不是话题');

    // I6（判别力）：空效用措辞。中文侧每条正则原本只写了「你」，而策展实际用
    // 「您」——这是 CMS 那条 curatedReason 逃逸的确切原因，不是漏写了某个词。
    const CMS_ZH = 'CMS 提供的这份“收费标准”通用信息是您理解美国 Medicare 支付机制的基础。它详细列出了 Medicare 支付医生或其他服务提供者的费用清单，对您的美国诊所报销策略至关重要。';
    const CMS_EN = 'This general information on "Fee Schedules" from CMS is fundamental for your understanding of the US Medicare payment system. It details the fee listings Medicare uses to pay doctors and other providers, which is crucial for your US clinic\'s reimbursement strategy.';
    ok(isReasonSlop({ curatedReason: CMS_ZH, curatedReasonEn: CMS_EN }),
      '线上那条 CMS why-it-matters 现在判为模板腔（中英两侧都命中）');
    ok(isReasonSlop({ curatedReason: '这有助于帮助您了解报销规则' }) && isReasonSlop({ curatedReason: '这有助于帮助你了解报销规则' }),
      '「您」与「你」两种人称同等覆盖（旧正则只认「你」）');
    ok(!isReasonSlop({ curatedReason: '腰骶矫形器的证据还是撑不起常规处方——效应量小、异质性高。继续当短期辅助用，别替代主动训练。' }),
      '真正的 take 不误伤');

    // I7（产物，挂 SKIP_ARTIFACT_ASSERTS）：单元断言证不了「闸在生产里被用了」。
    // 只约束闸上线之后新入库的条目：存量污染（8 条 AHPRA + CMS 那条）要靠幂等
    // 脚本清，不该卡住 cron——2026-08-12 gate H 全红挂掉四个 workflow 48 小时，
    // 那次教训就是「断言的作用域必须等于修复的作用域」。
    const GATE_SHIPPED = '2026-08-15';
    if (process.env.SKIP_ARTIFACT_ASSERTS) {
      console.log('  ⊘ SKIP_ARTIFACT_ASSERTS=1 —— 跳过 news.json 产物断言');
    } else if (!fs.existsSync(path.join(__dirname, '..', 'news.json'))) {
      console.log('  ⊘ news.json 不存在（fresh clone），跳过产物断言');
    } else {
      const items = (JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'news.json'), 'utf8')).items || [])
        .filter((i) => (i.firstSeen || '').slice(0, 10) >= GATE_SHIPPED);
      const junk = items.filter((i) => isJunkUrl(i.sourceUrl || ''));
      ok(junk.length === 0,
        `${GATE_SHIPPED} 起入库的条目里没有非文章 URL`
        + (junk.length ? ` —— ${junk.map((i) => i.sourceUrl).slice(0, 3).join(', ')}` : ''));
      // 盖章签名：同源多条共享毫秒级 publishedAt = 同一次 run 盖的章。
      const stamp = {};
      items.forEach((i) => {
        if (!/\.\d{3}Z$/.test(i.publishedAt || '') || (i.publishedAt || '').endsWith('.000Z')) return;
        (stamp[i.publishedAt] = stamp[i.publishedAt] || []).push(i.source);
      });
      const stamped = Object.entries(stamp).filter(([, v]) => v.length > 1);
      ok(stamped.length === 0,
        `${GATE_SHIPPED} 起没有「多条共享同一毫秒 publishedAt」的盖章簇`
        + (stamped.length ? ` —— ${stamped.map(([k, v]) => `${k}×${v.length}`).join(', ')}` : ''));
    }
  }

  // --------------------------------------------------------------------------
  console.log('\nJ. JSX 里 i18n 的 t 必须在本组件里取到（2026-08-14 白屏）');
  {
    // 2026-08-14 daily brief 整页打不开：DailyMasthead 里的「快讯」chip 写了
    // t('daily.flashes')，但这个组件没有 `const t = window.CD_T;` —— 本仓库的
    // t 不是模块级导入，是每个组件自己从 window 取的一行局部变量。
    //
    // 为什么静默：那个 chip 只在 edition.flashes 非空时渲染。写它的那天
    // （8-11）之后 cron 挂了两天，8-14 一次灌进 41 条、SECTION_CAP 溢出到
    // flashes，分支第一次执行 → ReferenceError 冒到 React 根 → root 清空、
    // 白屏、无降级。构建不会报（esbuild 把未声明标识符当全局放行），
    // 语法检查也不会报 —— 只有渲染到那条分支才炸。
    //
    // 所以这里查的是「作用域」而不是「能不能跑」：整页渲染没法在纯 node 里做，
    // 但「某个顶层组件用了 t 却没在自己块里声明」是纯静态的、可判定的。
    // 保守优先（这条进 npm test，四个 cron 都消费它，误报的代价是全线停摆）：
    // 行注释整行剥掉、只认顶层块、任何形式的 `const/let/var t =` 或
    // `function t(` 都算数。宁可漏，不可误。
    const scanUnresolvedT = (src) => {
      const lines = src.split('\n').map((l) => l.replace(/\/\/.*$/, '')); // 剥行注释；URL 里的 // 会顺带截断该行 → 只会漏报
      const bounds = [];
      lines.forEach((l, i) => {
        if (/^(export\s+)?(function |const [A-Za-z_$][\w$]*\s*=\s*(\(|function|React\.memo|memo))/.test(l)) bounds.push(i + 1);
      });
      const defs = new Set();
      lines.forEach((l, i) => {
        if (/\b(const|let|var)\s+t\s*=/.test(l) || /\bfunction\s+t\s*\(/.test(l)) defs.add(i + 1);
      });
      const bad = [];
      lines.forEach((l, i) => {
        if (!/(^|[^\w.$'"`])t\(/.test(l)) return;                 // 排除 split( / .t( / 'xxxt(' 之类
        let start = 0;
        for (const b of bounds) { if (b <= i + 1) start = b; else break; }
        const end = bounds.find((b) => b > start) || lines.length + 1;
        let declared = false;
        for (const d of defs) if (d >= start && d < end) declared = true;
        if (!declared) bad.push(`${i + 1}: ${lines[i].trim().slice(0, 60)}`);
      });
      return bad;
    };

    const jsxFiles = [];
    const appDir = path.join(__dirname, '..', 'design-system', 'app');
    for (const f of fs.readdirSync(appDir)) if (f.endsWith('.jsx')) jsxFiles.push(path.join(appDir, f));
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.jsx')) jsxFiles.push(p);
      }
    })(path.join(__dirname, '..', 'design-system', 'components'));

    const offenders = [];
    for (const f of jsxFiles) {
      for (const b of scanUnresolvedT(fs.readFileSync(f, 'utf8'))) offenders.push(`${path.basename(f)} L${b}`);
    }
    ok(offenders.length === 0,
      `${jsxFiles.length} 个 jsx 里没有「用了 t 却没在本组件声明」的调用`
      + (offenders.length ? ` —— ${offenders.slice(0, 3).join(' / ')}` : ''));

    // 判别力：把 8-14 那行的声明注释掉，这个扫描必须重新转红。
    const live = fs.readFileSync(path.join(appDir, 'app.main.jsx'), 'utf8');
    const reverted = live.replace(/^(\s*)const t = window\.CD_T;(\s*\/\/ 少了这行.*)$/m, '$1// const t = window.CD_T;');
    ok(reverted !== live && scanUnresolvedT(reverted).length > 0,
      '判别力：还原 DailyMasthead 的 const t 后，扫描立刻抓到（不是恒真断言）');
  }

  // --------------------------------------------------------------------------
  console.log('\nK. 换掉 news.json 的 items 数组就得同步 meta.totalItems（2026-08-14）');
  {
    // 2026-08-14 站点侧栏 All 显示 75、实际 71：fix-nonarticle-rows.js 掉了 6 行
    // 却没动 doc.meta.totalItems。这些修复脚本都记得重建 archive/index.json
    // （那是显式的一段代码），唯独漏了 news.json 自己那三行 meta —— 不对称。
    //
    // 漂移会自愈：news-refresh 每次 run 写 `totalItems: merged.length`。所以这
    // **不能**做成产物断言 —— npm test 在 refresh.yml 里跑在 news-refresh 之前，
    // 一条「meta.totalItems === items.length」的产物断言会正好卡死那次能治好它
    // 的 run（gate H 8-12/8-13 四个 cron 全挂 48h 就是这么来的）。
    // 静态断言没有这个问题：它只看提交进来的源码，绿了就一直绿。
    const scriptsDir = path.join(__dirname);
    const offenders = [];
    let checked = 0;
    for (const f of fs.readdirSync(scriptsDir)) {
      if (!f.endsWith('.js') || f.endsWith('.test.js')) continue;
      const src = fs.readFileSync(path.join(scriptsDir, f), 'utf8');
      if (!src.includes('news.json')) continue;
      const lines = src.split('\n').map((l) => l.replace(/\/\/.*$/, ''));
      // 「整个 items 数组被换掉」：map/enrich 不改条数，不在此列。
      const replaces = lines.some((l) => /[\w.]*\.items\s*=\s*(?!.*\.items\s*\.\s*map)/.test(l) && !/[=!]==?\s*$/.test(l));
      if (!replaces) continue;
      checked++;
      if (!/meta\.totalItems\s*=/.test(src)) offenders.push(f);
    }
    ok(checked > 0, `确实扫到了会换 items 数组的脚本（${checked} 个，否则这条断言是空转）`);
    ok(offenders.length === 0,
      '换 items 数组的脚本都同步了 meta.totalItems'
      + (offenders.length ? ` —— ${offenders.join(', ')}` : ''));

    // 判别力：把其中一个脚本的同步行去掉，这条必须转红。
    const probe = fs.readFileSync(path.join(scriptsDir, 'fix-nonarticle-rows.js'), 'utf8');
    ok(/meta\.totalItems\s*=/.test(probe) && !/meta\.totalItems\s*=/.test(probe.replace(/.*meta\.totalItems\s*=.*/g, '')),
      '判别力：去掉同步行后该脚本就落进 offenders（不是恒真断言）');
  }

  // ── L0 段：lint-daily 的 综述 守卫（2026-09-06）─────────────────────────────
  // 事故：`(?<![系])综述` 想排除「系统综述」，但 系-统-综-述 里紧挨 综述 的是「统」，
  // 所以守卫只排除了「系综述」——没人这么写，等于从未生效。平时被掩盖：只要当期有
  // 任一条 studyDesign = 综述 就吸收掉这次命中。2026-09-07 三条 系统综述、零条 综述，
  // lead 正确地写了「2 篇系统综述」，于是 lint 把一期正确的日报判红。
  // 这一段是 lint-daily 的 TYPE_KEYWORDS 第一次被断言覆盖。
  {
    console.log('\nL0. lint-daily 的 综述 守卫（不得再对「系统综述」误报）');
    const { TYPE_KEYWORDS } = require('./lint-daily');
    const zh = TYPE_KEYWORDS['综述'].find((re) => /综述/.test(re.source));
    const hits = (re, s) => re.test(s);
    ok(zh && !hits(zh, '系统综述') && !hits(zh, '今天共有 11 条新文献，其中 2 篇系统综述（最高分 85 分）值得关注。'),
      'L0-1: 「系统综述」不再命中 综述（2026-09-07 那句 lead 原文）');
    ok(hits(zh, '一篇叙述性综述') && hits(zh, '综述'),
      'L0-2: 裸 综述 / 叙述性综述 仍然命中（守卫没有把规则整条废掉）');
    ok(/\(\?<!系统\)综述/.test(zh.source),
      'L0-3: 回顾断言写全前缀「系统」（改回单字符类即重现该 bug）');
    const legacy = /(?<![系])综述/;
    ok(legacy.test('系统综述') && !zh.test('系统综述'),
      'L0-4 判别力：旧写法对「系统综述」误报 ∧ 新写法沉默');
    ok(TYPE_KEYWORDS['系统综述'].some((re) => re.test('系统综述')),
      'L0-5: 系统综述 档位本身照旧命中（两档没有互相吃掉）');
  }

  // ── L 段：lane split —— SIGNAL 只评证据，news/policy 永不进打分顶位 ──────────
  // 事故（2026-08-28 审计）：rubric 90+ 档含「重大监管/报销变化」，AHPRA 执法新闻
  // 与两条 CMS 付费新闻拿 90，压过全库所有 RCT；About 页却承诺「量证据强度，
  // 不量新闻热度」。修复 = evidence/intel 双 lane（scripts/lane.js + cdLaneOf）。
  {
    console.log('\nL. lane split（intel 不进打分顶位）');
    const { laneOf, isIntel, INTEL_SCORE_CAP } = require('./lane');

    // K1 单元：分类本身。odd tags[0]（专科词开头的 11 条历史条目）落 evidence。
    ok(laneOf({ tags: ['news'] }) === 'intel' && laneOf({ tags: ['policy'] }) === 'intel',
      'L1: news/policy → intel');
    ok(laneOf({ tags: ['research'] }) === 'evidence' && laneOf({ tags: ['guideline'] }) === 'evidence',
      'L1: research/guideline → evidence');
    ok(laneOf({ tags: [] }) === 'evidence' && laneOf({}) === 'evidence' && laneOf({ tags: ['sports'] }) === 'evidence',
      'L1: 无 tags / 非类型 tags[0] → evidence（历史兼容）');

    // K2 前后端镜像：app.data.jsx 的 cdLaneOf 必须与 scripts/lane.js 判同一对类型。
    // 静态扫描（J 段手法）——两边真源都点名 news 与 policy，谁单方面改了就转红。
    const appData = fs.readFileSync(path.join(__dirname, '..', 'design-system', 'app', 'app.data.jsx'), 'utf8');
    const cdLaneSrc = (appData.match(/cdLaneOf\s*=[\s\S]{0,300}/) || [''])[0];
    ok(/['"]news['"]/.test(cdLaneSrc) && /['"]policy['"]/.test(cdLaneSrc),
      'L2: 前端 cdLaneOf 与 scripts/lane.js 判定同一对类型（news+policy）');

    // K3 bundle 同步：intel 徽章改在 NewsCard 真源里，bundle 是生成物——
    // 「改了源忘了 build-bundle」正是第 7 条硬约束的静默故障形态。
    const cardSrc = fs.readFileSync(path.join(__dirname, '..', 'design-system', 'components', 'feed', 'NewsCard.jsx'), 'utf8');
    const bundle = fs.readFileSync(path.join(__dirname, '..', 'design-system', 'app', 'components.bundle.jsx'), 'utf8');
    ok(/intelChip/.test(cardSrc) && /intelChip/.test(bundle),
      'L3: NewsCard 的 intel 徽章已进 components.bundle（build-bundle 没漏跑）');

    // K4 选稿层強制分类：任何按 curatedScore 降序排的脚本都必须 require('./lane')。
    // 与 wiring 同一哲学——不是「必须过滤」（有的排序是合法的全池排序），而是
    // 逼新选稿脚本的作者在出生那一刻回答「intel 进不进我的顶位」。
    const scoreSortRe = /curatedScore(\s*\|\|\s*0)?\s*\)?\s*-\s*\(?\s*a\.curatedScore/;
    const offenders = [];
    let scanned = 0;
    for (const f of fs.readdirSync(__dirname).filter((x) => x.endsWith('.js') && !x.endsWith('.test.js'))) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
      if (!scoreSortRe.test(src)) continue;
      scanned++;
      if (!/require\(['"]\.\/lane['"]\)/.test(src)) offenders.push(f);
    }
    ok(scanned >= 5, `L4: 确实扫到了按分排序的脚本（${scanned} 个，否则这条空转）`);
    ok(offenders.length === 0,
      'L4: 按 curatedScore 排序的脚本都引了 ./lane' + (offenders.length ? ` —— 漏：${offenders.join(', ')}` : ''));
    // 判别力：把 linkedin-brief 的 require 拿掉，它必须落进 offenders。
    const probeLB = fs.readFileSync(path.join(__dirname, 'linkedin-brief.js'), 'utf8');
    ok(scoreSortRe.test(probeLB)
      && !/require\(['"]\.\/lane['"]\)/.test(probeLB.replace(/.*require\(['"]\.\/lane['"]\).*/g, '')),
      'L4 判别力：去掉 require 后 linkedin-brief 即违规（非恒真）');

    // K5（产物，挂 SKIP_ARTIFACT_ASSERTS）：news-refresh 的确定性封顶在生产里生效。
    // 只管修复上线后的新条目（firstSeen ≥ CAP_SINCE）——历史分数是 pinned 的，
    // 展示层已不再读它们，不回写（数据文件归 cron）。
    // L5b（代码，不挂开关）：carry 路径恢复 archive 原分之后也要封顶。2026-12-06 一条
    // 已改标 news 的行被恢复成它当 research 时的 80 分，L5 红 → 所有 cron 被挡。
    const nrSrc = fs.readFileSync(path.join(__dirname, 'news-refresh.js'), 'utf8');
    const carryBlock = (nrSrc.split('existing = (old.items || [])')[1] || '').split('} catch {}')[0];
    ok(/INTEL_SCORE_CAP/.test(carryBlock.split('curatedScore: prior.curatedScore')[1] || ''),
      'L5b: carry 路径在恢复 archive 原分之后再做 intel 封顶');
    const CAP_SINCE = '2026-08-30';
    if (process.env.SKIP_ARTIFACT_ASSERTS) {
      console.log('  ⊘ SKIP_ARTIFACT_ASSERTS=1 —— 跳过 news.json 产物断言');
    } else {
      const feed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'news.json'), 'utf8'));
      const fresh = (feed.items || []).filter((i) => (i.firstSeen || '') >= CAP_SINCE && isIntel(i));
      const over = fresh.filter((i) => i.curatedScore > INTEL_SCORE_CAP);
      ok(over.length === 0,
        `L5: ${CAP_SINCE} 起新入库的 intel 条目分数 ≤${INTEL_SCORE_CAP}（本次 ${fresh.length} 条在辖）`
        + (over.length ? ` —— 违规：${over.map((i) => `${i.curatedScore} ${(i.title || '').slice(0, 40)}`).join(' | ')}` : ''));
    }
  }

  // ── M 段：correspondence gate —— 读者来信/更正/勘误不是研究 ─────────────────
  // 事故（2026-08-29 审计）：PTJ 读者来信（标题=整段引文+DOI）打 65 分上线，
  // 还进了 08-28 LinkedIn top-3 第三位；语料另有 Correction:×3、Comment on、
  // Letter to the editor 共 7 行。JOURNAL_FRONT_MATTER 抓不住它们：那套是
  // 方括号 section 标签 + SOFT 否决，而「关于康复论文的信」永远带康复词，
  // SOFT 一定被救回。标题形态才是可靠信号 → isCorrespondenceItem 硬丢。
  {
    console.log('\nM. correspondence gate（letters/corrections 不当研究发布）');
    const { isCorrespondenceItem, isRehabRelevant } = require('./news-refresh');

    // 线上真实漏网样本（M1 全部命中）。第一条就是 08-28 还在 feed 里的 PTJ 信。
    const LIVE_LETTER = 'On "Early mobilization in patients with aneurysmal subarachnoid hemorrhage: a prospective observational study." Hernandez S, Tipping C, Deane AM, et al. Phys Ther. 2026;106(4):pzag031. https://doi.org/10.1093/ptj/pzag031.';
    const leaked = [
      LIVE_LETTER,
      'Comment on “swedish massage versus hip strengthening exercises for pain and function in older adults”',
      'Correction: ACTIVATE: physical activity assessment, prescription and promotion in clinical practice',
      'Letter to the editor: Pain Catastrophization and Fear of Movement Are Potential Moderators',
    ];
    for (const t of leaked) {
      ok(isCorrespondenceItem({ title: t }), `M1: 命中 —— ${t.slice(0, 46)}…`);
    }

    // M2 防误伤：真实研究标题里的形近开头必须放行。
    const legit = [
      'Correction of thoracic kyphosis with bracing in adolescent idiopathic scoliosis: a cohort study',
      'Response to exercise in patients with heart failure: a systematic review',
      'Effect of Global Postural Re-Education in Individuals With Text Neck Syndrome: A Randomized Controlled Trial.',
      'Commentary matters: how editorials shape physiotherapy practice',
    ];
    for (const t of legit) {
      ok(!isCorrespondenceItem({ title: t }), `M2: 放行 —— ${t.slice(0, 46)}…`);
    }

    // M3 判别力（成对）：旧链为什么放走了它——relevance gate 对这条信无能为力
    // （信讲的就是康复论文，必然带康复词），新 gate 接住。两半都真才说明修复
    // 落在了正确的层。
    ok(isRehabRelevant({ title: LIVE_LETTER, summary: '' }) && isJunkItem({ title: LIVE_LETTER }),
      'M3: 旧链（relevance）放行 ∧ 新链（isJunkItem→correspondence）接住');

    // M4 方括号 front matter 仍是 SOFT：康复相关的 [Editorial] 是合法内容，
    // 不得被 correspondence 硬杀（那是 studyDesign/非证据顶位守卫的辖区）。
    ok(!isCorrespondenceItem({ title: '[Editorial] Rehabilitation after critical illness: time to deliver' }),
      'M4: 方括号 tag 不硬杀（SOFT 语义保留）');

    // M5（产物，挂 SKIP_ARTIFACT_ASSERTS）：gate 上线后新入库零 correspondence。
    // 存量由 fix-correspondence-rows.js（Cindy 本地跑）+ carry 自愈清掉，不辖。
    const GATE_SINCE = '2026-08-30';
    if (process.env.SKIP_ARTIFACT_ASSERTS) {
      console.log('  ⊘ SKIP_ARTIFACT_ASSERTS=1 —— 跳过 news.json 产物断言');
    } else {
      const feed2 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'news.json'), 'utf8'));
      const bad = (feed2.items || []).filter((i) => (i.firstSeen || '') >= GATE_SINCE && isCorrespondenceItem(i));
      ok(bad.length === 0,
        `M5: ${GATE_SINCE} 起新入库零 correspondence`
        + (bad.length ? ` —— 违规：${bad.map((i) => (i.title || '').slice(0, 40)).join(' | ')}` : ''));
    }
  }

  // ── N 段：permalink 默认语言 = en（2026-08-29 翻转）───────────────────────
  // 事故：sitemap 的 1028 条裸 permalink,爬虫抓到的 title/og 全是中文——EN SEO
  // 是三个止损锚点之一,却被自家 worker 默认语言压着。翻转后,任何一侧"顺手改回
  // zh 默认"或"显式 lang 被删掉"都是静默回归,三条静态扫描各守一侧。
  {
    console.log('\nN. permalink 默认语言（EN-first 分发一致性）');
    const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'worker.js'), 'utf8');
    ok(/get\('lang'\)\s*===\s*'zh'\s*\?\s*'zh'\s*:\s*'en'/.test(workerSrc),
      'N1: worker 裸链接默认 en（zh 需显式 ?lang=zh）');
    ok(!/get\('lang'\)\s*===\s*'en'\s*\?\s*'en'\s*:\s*'zh'/.test(workerSrc),
      'N1 判别力：旧的 zh 默认形态已不存在（改回去即转红）');
    const cardSrc2 = fs.readFileSync(path.join(__dirname, '..', 'design-system', 'components', 'feed', 'NewsCard.jsx'), 'utf8');
    ok(/set\('lang',\s*window\.CD_LANG\s*===\s*'zh'\s*\?\s*'zh'\s*:\s*'en'\)/.test(cardSrc2),
      'N2: copy-link 两种语言都显式带 lang（zh 读者的分享卡不因默认翻转变英文）');
    const emailSrc = fs.readFileSync(path.join(__dirname, 'weekly-signal-email.js'), 'utf8');
    ok(/lang=\$\{EN \? 'en' : 'zh'\}/.test(emailSrc),
      'N3: 周报邮件两版链接都显式带 lang（zh 订阅者不落 EN 页）');
  }

  // ── O 段：周报邮件自动发送（2026-08-30 止损复盘决策）──────────────────────
  // 事故：draft-and-wait 设计下 EN 周报 8 周 0 期发出——cron 半边全绿,人肉半边
  // 静默断掉,没有任何东西报警。自动发送是 Cindy 对「发布永远由人」的显式豁免
  // (PRINCIPLES.md 已记录)。这里守住"别被无声改回 draft-only":那正是复发形态。
  {
    console.log('\nO. 周报邮件 auto-send（draft-and-wait 不得无声回归）');
    const mailSrc = fs.readFileSync(path.join(__dirname, 'weekly-signal-email.js'), 'utf8');
    ok(/await sendBroadcast\(/.test(mailSrc) && /DRAFT_ONLY/.test(mailSrc),
      'O1: 发送调用在主路径上,逃生口是显式 DRAFT_ONLY 而非默认');
    ok(!/send intentionally omitted/.test(mailSrc),
      'O1 判别力：旧 draft-only 注释形态已不存在（整段还原即转红）');
    // O2（2026-09-08，从 Actions 日志读出）：EN segment 0 联系人 → Resend 422
    // "no contacts" → 脚本 exit 1 → 整个 job 红 → 提交步被跳过，ZH 已发出的那期
    // 和周报文件一起蒸发（#11 8-30、#12 9-06 两次一模一样）。空受众是状态不是故障。
    ok(/res\.status === 422 && \/no contacts\/i\.test\(body\)/.test(mailSrc) && /skipped: 'empty-audience'/.test(mailSrc),
      'O2: 空受众的 422 走 skip（留草稿、exit 0），不再把周报 job 打红');
    ok(/sent\.skipped === 'empty-audience'/.test(mailSrc), 'O2 接线：主路径消费 skip 信号');
  }

  // ── P 段：2026-08-30 对抗式审查的三个显示层修复（静默回退高危）──────────
  // ①信源数口径：7-04 统一成 50 后又漂到 56（sources.json 实际条数），About/
  //   meta/RSS 五种口径并存。能算的已改为读 CD_SOURCES；写死的文案在这里与
  //   sources.json 对账——sources.json 变了这里就转红，逼着改文案。
  // ②「本周信号榜」只收 evidence：该榜生于 6-14、只在安静日渲染，8-29 lane
  //   split 改造漏了它——8-30 审查时两条 pinned-90 Medicare policy 顶着
  //   SIGNAL 徽章霸榜。安静日专属 = 回退后可以躲很多天，必须断言。
  // ③RSS top-20 只收 evidence：RSS 按分排序，是 lane split 漏掉的打分顶位
  //   （8-30 实况：前三条全是 90 分 policy，频道名还叫 PT Research Signal）。
  {
    console.log('\nP. 显示层一致性（2026-08-30 审查修复不得回退）');
    const srcTruth = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sources.json'), 'utf8')).length;
    const NUM_RE = /(\d{1,3})\s*(?:个专业信源|个信源|(?:specialty\s+)?sources\b)/gi;
    for (const rel of ['index.html', 'design-system/app/app.data.jsx', 'scripts/news-refresh.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', ...rel.split('/')), 'utf8');
      const nums = [...src.matchAll(NUM_RE)].map((m) => Number(m[1]));
      ok(nums.length > 0 && nums.every((n) => n === srcTruth),
        `P1: ${rel} 里的信源数（${[...new Set(nums)].join(',') || '无'}）与 sources.json 实数（${srcTruth}）一致`);
    }
    const shellSrc = fs.readFileSync(path.join(__dirname, '..', 'design-system', 'app', 'app.shell.jsx'), 'utf8');
    ok(/if \(!s\.publishedAt \|\| s\.lane === 'intel'\) return false;/.test(shellSrc),
      'P2: 本周信号榜过滤 intel lane（quiet-day 榜不再被 policy 高分霸榜）');
    const refreshSrc = fs.readFileSync(path.join(__dirname, 'news-refresh.js'), 'utf8');
    ok(/const top = merged\.filter\(\(i\) => !isIntel\(i\)\)\.sort/.test(refreshSrc),
      'P3: RSS top-20 只取 evidence lane（按分排序的顶位不给 news/policy）');
  }

  // ── Q 段：EN 品牌全称一致（2026-08-30 定名 Cadence Evidence）──────────────
  // 背景：Google/LinkedIn 上「cadence + 临床词」命名空间全被实体诊所占据，EN 面
  // 全称定为可独占的两词短语（PRINCIPLES.md 品牌名分治）。品牌串散在 worker
  // （边缘 head 改写）、app.main（客户端 title）、index.html（静态 head）、RSS
  // 频道名、周报 masthead/发件人、X thread 头——正是「改一处漏五处」的静默漂移
  // 形态。这里不写死 EN 品牌值，只断言各处与 worker 基准相等；zh 刊名
  // 'Cadence 步频' 反过来写死当锚点——它是 8-25 分治决策的不变量，EN 改名不得
  // 波及，谁动它就该转红引人来看。regex 若因重构匹配不到会 fail 而非恒真。
  {
    console.log('\nQ. EN 品牌全称一致（worker/app/index/RSS/email/X 互锁）');
    const wSrc = fs.readFileSync(path.join(__dirname, '..', 'worker.js'), 'utf8');
    const mSrc = fs.readFileSync(path.join(__dirname, '..', 'design-system', 'app', 'app.main.jsx'), 'utf8');
    const iSrc = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const rSrc = fs.readFileSync(path.join(__dirname, 'news-refresh.js'), 'utf8');
    const eSrc = fs.readFileSync(path.join(__dirname, 'weekly-signal-email.js'), 'utf8');
    const xSrc = fs.readFileSync(path.join(__dirname, 'x-thread.js'), 'utf8');
    const ZH_BRAND = 'Cadence 步频';
    // EN 品牌以「zh 臂 = 步频刊名」的三元式定位（app.main 里 i18n 三元式遍地，
    // 锚 zh 臂才不会抓错行）。
    const ternEn = (src) => (src.match(new RegExp(`'en'\\s*\\?\\s*'([^']+)'\\s*:\\s*'${ZH_BRAND}'`)) || [])[1];
    const BRAND = ternEn(wSrc);
    ok(!!BRAND && BRAND !== 'Cadence', `Q1: worker 的 EN 品牌是全称（'${BRAND}'，非裸 Cadence——裸词 SERP 归诊所）`);
    ok(ternEn(mSrc) === BRAND, `Q2: app.main 客户端 title 后缀与 worker 一致（${ternEn(mSrc)}）`);
    const siteName = (iSrc.match(/og:site_name" content="([^"]+)"/) || [])[1];
    ok(siteName === BRAND, `Q3: index.html og:site_name 与 worker 一致（${siteName}）`);
    ok(new RegExp(`<title>${BRAND} — `).test(iSrc), 'Q3: index.html <title> 以品牌全称开头');
    ok(new RegExp(`<title>${BRAND} — PT Research Signal</title>`).test(rSrc), 'Q4: RSS 频道名带品牌全称');
    const mastheads = [...eSrc.matchAll(/masthead: '([^']+)'/g)].map((m) => m[1]);
    ok(mastheads.includes(BRAND) && mastheads.includes(ZH_BRAND),
      `Q5: 周报 masthead EN/zh 两版各归其名（${mastheads.join(' / ')}）`);
    const froms = [...eSrc.matchAll(/'([^'<]+) <weekly@incadencept\.com>'/g)].map((m) => m[1]);
    ok(froms.includes(BRAND) && froms.includes(ZH_BRAND),
      `Q5: 周报发件人名 EN/zh 两版各归其名（${froms.join(' / ')}）`);
    ok(new RegExp(`🏃 ${BRAND} · `).test(xSrc) && new RegExp(`🏃 ${ZH_BRAND} · `).test(xSrc),
      'Q6: X thread 头 EN 用全称、zh 用步频刊名');
  }

  // ── R 段：GSC 认证走 OAuth（SA key 被组织策略永久堵死）────────────────────
  // 2026-08-31：配 GSC_SA_KEY 时发现 Google "Secure by default" 组织策略
  // (iam.disableServiceAccountKeyCreation) 禁止创建服务账号密钥——CMU 账号和
  // 个人 Gmail 都被堵，不是选择而是硬约束。OAuth refresh token 不需要 SA key。
  // 守两侧：OAuth 分支还在（被"简化"掉就退回不可用状态），且它优先于 SA。
  {
    console.log('\nR. GSC 认证路径（OAuth 优先，SA key 已被组织策略堵死）');
    const wb = fs.readFileSync(path.join(__dirname, 'weekly-brief.js'), 'utf8');
    ok(/GSC_OAUTH_JSON/.test(wb) && /grant_type:\s*'refresh_token'/.test(wb),
      'R1: weekly-brief 有 OAuth refresh-token 认证路径');
    // 顺序：oauthRaw 必须在 saRaw 之前被判定（三元式左臂），否则 SA 会先跑并失败。
    ok(/oauthRaw\s*\n?\s*\?\s*await gscTokenOAuth/.test(wb),
      'R2: OAuth 优先于 legacy SA key（SA 只在无 OAuth 时兜底）');
    ok(fs.existsSync(path.join(__dirname, 'gsc-oauth-setup.js')),
      'R3: 换 token 的一次性脚本在（凭证过期时人要能重跑）');
    const wiring = JSON.parse(fs.readFileSync(path.join(__dirname, '_wiring.json'), 'utf8'));
    ok(!!wiring.oneoff['gsc-oauth-setup.js'], 'R3: 且已登记为 oneoff（本地跑，不进 CI）');
  }

  // 一条中文 take 裸奔到 EN 面（2026-08-31，news-1788216947366-2）：gemini 漏产
  // curatedReasonEn → repairMissingFields 的必填清单没含 take 字段 → lint-daily
  // 只报不修 → 前端按 06-11「缺双语回落原文」约定照渲染——四层全绿地漏。
  // 修复：必填清单纳入两个 take 字段 + isReasonIncomplete 进重写/backfill +
  // 前端 EN 面 CJK 兜底。此段守这三处接线不被回退。
  {
    console.log('\nS. take 双语覆盖：curatedReasonEn 缺失/混中文 = 待修，EN 面不得渲染中文 take');
    ok(isReasonIncomplete({ curatedReason: '中文 take', curatedReasonEn: '' }), 'S1: En 空串 = incomplete');
    ok(isReasonIncomplete({ curatedReason: '中文 take' }), 'S1: En 字段缺失 = incomplete（8-31 线上就是这形态）');
    ok(isReasonIncomplete({ curatedReason: '中文 take', curatedReasonEn: 'take with 中文 residue' }), 'S1: En 混 CJK = incomplete');
    ok(!isReasonIncomplete({ curatedReason: '中文 take', curatedReasonEn: 'A clean English take.' }), 'S1: 双语齐全不误伤');
    ok(!isReasonIncomplete({}), 'S1: 整条 take 缺失归 repairMissingFields 管，不属此谓词');
    // 语义分离：slop 判文案质量、incomplete 判双语覆盖。I6 的纯中文好 take 负例
    // 必须保持非 slop——否则等于偷改了 slop 闸的含义。
    const GOOD_ZH_ONLY = { curatedReason: '腰骶矫形器的证据还是撑不起常规处方——效应量小、异质性高。继续当短期辅助用，别替代主动训练。' };
    ok(!isReasonSlop(GOOD_ZH_ONLY) && isReasonIncomplete(GOOD_ZH_ONLY), 'S2: 两谓词各管各的（好文案仍可 incomplete）');
    // 接线断言（防「谓词写好了没接上」——本仓库的头号故障类）：
    const nr = fs.readFileSync(path.join(__dirname, 'news-refresh.js'), 'utf8');
    ok(/const MISSING_REQUIRED = \[[^\]]*'curatedReason'\s*,\s*'curatedReasonEn'[^\]]*\]/.test(nr),
      'S3: MISSING_REQUIRED 含 curatedReason + curatedReasonEn');
    ok(nr.includes('isReasonSlop(c) || isReasonIncomplete(c)'), 'S3: repairBoilerplateReasons 的过滤含 incomplete');
    ok(fs.readFileSync(path.join(__dirname, 'backfill-reasons.js'), 'utf8').includes('isReasonIncomplete'),
      'S3: backfill-reasons 用同一谓词（存量清洗路径）');
    const am = fs.readFileSync(path.join(__dirname, '..', 'design-system', 'app', 'app.main.jsx'), 'utf8');
    ok(am.includes("why: s.whyEn || (/[一-鿿]/.test(s.why || '') ? '' : s.why)"), 'S4: L() EN 面 why 有 CJK 兜底（display insurance）');
    ok(am.includes("limitation: s.limitationEn || (/[一-鿿]/.test(s.limitation || '') ? '' : s.limitation)"), 'S4: limitation 同');
    // S5（产物，挂 SKIP_ARTIFACT_ASSERTS）：作用域=修复上线后新入库，存量缺口
    // 由 backfill-reasons 清，不卡 cron（gate H 2026-08-12 的教训：断言作用域
    // 必须等于修复作用域）。
    const S_SHIPPED = '2026-09-01';
    if (process.env.SKIP_ARTIFACT_ASSERTS) {
      console.log('  ⊘ SKIP_ARTIFACT_ASSERTS=1 —— 跳过 news.json 产物断言');
    } else if (!fs.existsSync(path.join(__dirname, '..', 'news.json'))) {
      console.log('  ⊘ news.json 不存在（fresh clone），跳过产物断言');
    } else {
      const sItems = (JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'news.json'), 'utf8')).items || [])
        .filter((i) => (i.firstSeen || '').slice(0, 10) >= S_SHIPPED);
      const inc = sItems.filter(isReasonIncomplete);
      ok(inc.length === 0,
        `S5: ${S_SHIPPED} 起入库的条目 take 双语齐全`
        + (inc.length ? ` —— ${inc.map((i) => i.id).slice(0, 3).join(', ')}` : ''));
    }
  }

  // ── T 段：内部文档不得随部署公开（2026-09-08 审查）──────────────────────
  // 事故：.assetsignore 只点名了 README.md / PUBLISHING.md，于是 PRINCIPLES.md /
  // DECISIONS-pending.md / STRATEGY-US.md / CLAUDE.md / briefs/weekly/*.md /
  // _design-review/*.md 全部在 incadencept.com/<path> 直接可读——含运营者姓名、
  // 「订阅=0」的止损数据、匿名约束原文。规则改为按类排除；这里守两件事：
  // ①内部产物的类都在清单里；②app 真要 fetch 的路径没有被顺手排掉（否则站点白屏）。
  {
    console.log('\nT. .assetsignore：内部文档按类排除，站点资产不误伤');
    const ig = fs.readFileSync(path.join(__dirname, '..', '.assetsignore'), 'utf8')
      .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const MUST_IGNORE = ['*.md', 'briefs/email/', 'briefs/weekly/', '_design-review/', 'handoff/',
      'linkedin/', 'linkedin-card-redesign/', 'x/', 'xhs/', 'inject/', '.cadence-backup/',
      'embeddings.json', 'scripts/', '.github/', 'worker.js', 'wrangler.jsonc', 'cron-worker/'];
    for (const pat of MUST_IGNORE) ok(ig.includes(pat), `T1: .assetsignore 含 ${pat}`);
    // app.data.jsx / app.main.jsx / worker.js / index.html 的 fetch 与资源路径——
    // 任何一条被整目录排除，站点就静默白屏（Workers 404）。
    const MUST_SERVE = ['news.json', 'journals.json', 'sources.json', 'archive/', 'briefs/daily/',
      'briefs/', 'design-system/', 'vendor/', 'index.html', '404.html', 'rss.xml', 'sitemap.xml',
      'robots.txt', 'favicon.svg', 'og-card.png', 'og/', '*.json', '*.html', '*.js', '*.css', '*.svg', '*.png', '*.woff2'];
    for (const pat of MUST_SERVE) ok(!ig.includes(pat), `T2: .assetsignore 不含 ${pat}（app 需要它）`);
  }

  // ── U 段：策展输入与确定性质量闸（2026-09-08 审查）─────────────────────
  // ①摘要 800 字符截断：近 30 天 120 条 PubMed 摘要中位 1,983 字符，结构化摘要
  //   Results 段起点 ≥800 的 57/84（68%）、Conclusions 79/84（94%）——打分「量效应量」
  //   却看不到结果；线上一条 85 分 SR 的 take 写成将来时「will elucidate」。
  // ②「只保留 >= 65」只在 prompt 里：9-07 三条 Archives PM&R 目录页/编委页/刊头
  //   打 40 分照样上线，日报 7 条含 3 条。现在：标题形状进 isJunkItem，分数下限
  //   进 isBelowFloor，两者同时接在新条目链与 carry 链上（carry 自愈存量）。
  {
    console.log('\nU. 策展输入上限 + 分数下限 + 目录页闸（不得回退到 800 / 仅 prompt）');
    const nr = fs.readFileSync(path.join(__dirname, 'news-refresh.js'), 'utf8');
    ok(typeof RAW_TEXT_MAX === 'number' && RAW_TEXT_MAX >= 3000, `U1: RAW_TEXT_MAX=${RAW_TEXT_MAX} ≥ 3000（覆盖结构化摘要的 Results/Conclusions）`);
    ok(!/(slice|substring)\(0,\s*800\)/.test(nr) && !/maxCharacters:\s*800\b/.test(nr),
      'U1 判别力：旧的 800 字面量已不在 news-refresh.js（回退即转红）');
    for (const use of ['maxCharacters: RAW_TEXT_MAX', '${abstract}`.slice(0, RAW_TEXT_MAX)', "xmlTag(b, 'content')).slice(0, RAW_TEXT_MAX)", 'item.text?.substring(0, RAW_TEXT_MAX)'])
      ok(nr.includes(use), `U1 接线：${use.slice(0, 40)}…`);
    for (const t of ['Masthead', 'Ed Board page', 'Table of Contents', 'Editorial Board', 'Issue Information'])
      ok(isJunkItem({ title: t, summary: 'x' }), `U2: 目录页/编委页/刊头标题「${t}」= junk`);
    ok(!isJunkItem({ title: 'Contents of a physiotherapy curriculum: a national survey', summary: 'x' }), 'U2: 含 contents 的真标题不误伤');
    ok(!isJunkItem({ title: 'Effects of ankle-foot orthosis-related conditions on muscle activity after stroke', summary: 'x' }), 'U2: 普通标题不误伤');
    ok(SCORE_FLOOR === 65, 'U3: SCORE_FLOOR = 65（最低展示档的下沿，SignalScore.jsx）');
    ok(isBelowFloor({ curatedScore: 40 }) && isBelowFloor({ curatedScore: 64 }) && isBelowFloor({}), 'U3: 40 / 64 / 无分 = below floor');
    ok(!isBelowFloor({ curatedScore: 65 }) && !isBelowFloor({ curatedScore: 79 }), 'U3: 65 / 79 通过');
    ok(nr.includes(`只保留 curatedScore >= ${SCORE_FLOOR} 的条目`), 'U3: prompt 的 keep-rule 与 SCORE_FLOOR 同值（两处口径互锁）');
    ok(nr.includes('if (!isBelowFloor(i)) return true;'), 'U4 接线：新条目链有分数下限');
    ok(nr.includes('.filter((i) => !isJunkItem(i))') && nr.includes('.filter((i) => !isBelowFloor(i))'), 'U4 接线：carry 链跑 junk 闸 + 分数下限（存量自愈）');
    ok(!!JSON.parse(fs.readFileSync(path.join(__dirname, '_wiring.json'), 'utf8')).oneoff['fix-front-matter-rows.js'], 'U4: archive 清理脚本已登记 oneoff');
    // U5（产物，挂 SKIP_ARTIFACT_ASSERTS）：作用域 = 闸上线后新入库（S5 同款拆法，
    // 不拿存量卡 cron——gate H 2026-08-12 的教训）。
    const U_SHIPPED = '2026-09-09';
    if (process.env.SKIP_ARTIFACT_ASSERTS) {
      console.log('  ⊘ SKIP_ARTIFACT_ASSERTS=1 —— 跳过 news.json 产物断言');
    } else if (!fs.existsSync(path.join(__dirname, '..', 'news.json'))) {
      console.log('  ⊘ news.json 不存在（fresh clone），跳过产物断言');
    } else {
      const uItems = (JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'news.json'), 'utf8')).items || [])
        .filter((i) => (i.firstSeen || '').slice(0, 10) >= U_SHIPPED);
      const bad = uItems.filter((i) => isJunkItem(i) || isBelowFloor(i));
      ok(bad.length === 0,
        `U5: ${U_SHIPPED} 起入库的条目零目录页、零 <${SCORE_FLOOR}`
        + (bad.length ? ` —— ${bad.map((i) => `${i.curatedScore}·${(i.title || '').slice(0, 30)}`).slice(0, 3).join(' | ')}` : ''));
    }
  }

  // ── V 段：搜索框使用遥测（2026-09-09 决策：先量一周，再决定建不建「问证据」bot）──
  // 这是站点第一份埋点，专门回答一个问题：有没有人在用搜索框。它的失败模式恰好是
  // 本文件开头那种——写好了、部署了、但一条数据都没进来，一周后复盘时才发现（KV 没绑、
  // /api/* 没进 run_worker_first 被资产层 404、前端 beacon 没接）。三处接线各守一条，
  // 外加 worker 写的 key 形状与报告脚本读的形状互锁（改了一边另一边静默读成 null）。
  {
    console.log('\nV. 搜索遥测：/api/ping 三处接线 + key 形状互锁');
    const wr = fs.readFileSync(path.join(__dirname, '..', 'wrangler.jsonc'), 'utf8');
    const wk = fs.readFileSync(path.join(__dirname, '..', 'worker.js'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'design-system', 'app', 'app.main.jsx'), 'utf8');
    const rep = fs.readFileSync(path.join(__dirname, 'search-log-report.js'), 'utf8');
    ok(/"run_worker_first":\s*\[[^\]]*"\/api\/\*"/.test(wr), 'V1: wrangler.jsonc run_worker_first 含 "/api/*"（否则资产层先 404）');
    const kv = wr.match(/"binding":\s*"SEARCH_LOG",\s*"id":\s*"([^"]+)"/);
    ok(!!kv, 'V1: wrangler.jsonc 有 SEARCH_LOG KV 绑定');
    ok(!!kv && /^[0-9a-f]{32}$/.test(kv[1]),
      `V1: SEARCH_LOG id 已填真值（现在是 "${kv ? kv[1] : '?'}"）—— 先 npx wrangler kv namespace create SEARCH_LOG 再粘 id`);
    ok(wk.indexOf("'/api/ping'") > -1 && wk.indexOf("'/api/ping'") < wk.indexOf('env.ASSETS.fetch(request)'),
      'V2: worker.js 在取资产之前分流 /api/ping');
    ok(wk.includes("request.headers.get('origin') !== url.origin"), 'V2: /api/ping 只收同源 POST');
    ok(wk.includes('expirationTtl'), 'V2: 事件 key 带过期（KV 不是无限日志）');
    ok(app.includes("sendBeacon('/api/ping'") && app.includes("t: 's'") && app.includes("t: 'v'"),
      'V3: app.main.jsx 发搜索(s)与页面访问(v)两种 beacon');
    // 形状互锁：worker 写 s:day:uid:lang:hits:view:q（7 段）/ v:day:uid:lang:m（5 段）。
    const sKey = wk.match(/key = `s:([^`]+)`/); const vKey = wk.match(/key = `v:([^`]+)`/);
    ok(!!sKey && sKey[1].split(':').length === 6, 'V4: worker s-key 为 7 段');
    ok(!!vKey && vKey[1].split(':').length === 4, 'V4: worker v-key 为 5 段');
    ok(rep.includes("p[0] === 's' && p.length === 7") && rep.includes("p[0] === 'v' && p.length === 5"),
      'V4: search-log-report.js 按同样段数解析（改 key 形状必须两边同改）');
    // V5（2026-11-09）：机器流量不得计入遥测。当天云机房的无头 Chrome 每分钟写一条 v，
    // 用掉 KV 免费档日写入额度的一半以上，并稀释「搜索占访问比」的分母。两层各守一条，
    // 再用真实 UA 样本跑一遍 worker 的判定函数（只测字符串存在挡不住正则写错）。
    ok(/if \(navigator\.webdriver\) return;[\s\S]{0,200}sendBeacon\('\/api\/ping'/.test(app),
      'V5: app.main.jsx 在发 beacon 之前跳过 navigator.webdriver');
    const uaCheck = wk.indexOf("isAutomatedUA(request.headers.get('user-agent'))");
    ok(uaCheck > -1 && uaCheck < wk.indexOf('env.SEARCH_LOG.put('), 'V5: worker.js 在写 KV 之前按 UA 过滤');
    const fnSrc = wk.match(/function isAutomatedUA\(ua\) \{[\s\S]*?\n\}/);
    ok(!!fnSrc, 'V5: worker.js 定义了 isAutomatedUA');
    if (fnSrc) {
      const isAuto = new Function(fnSrc[0] + '; return isAutomatedUA;')();
      const bots = [
        '', null,
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
      ];
      const humans = [
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50',
      ];
      ok(bots.every(u => isAuto(u) === true), 'V5: 无头 Chrome / Linux 桌面 / 爬虫 / 空 UA 判为机器');
      ok(humans.every(u => isAuto(u) === false), 'V5: Mac / Windows / iPhone / Android / 微信内置浏览器判为真人');
    }
  }

  // ── W 段：poster 刊名短名（2026-09-17，daily-poster 设计交付的前置条件）──────
  // 交付文档把 journal 定成 nowrap 单行、schema maxLength=34。超了不报错，是把
  // 幻灯片编号顶出 1080×1350 的画布 —— 「对 CI 静默、对读者响」，本仓库的老朋友。
  // 语料实测：96 期 612 行里 57 个不同刊名，29 个超 34 字符（占 42% 的行）。
  //
  // 这段守的不是「有张表」，是**表不许是新发明的**。短名全部来自 sources.json 的
  // { name, journalName } 与 journals.json 的 aliases —— 两张 Cindy 本来就在维护的
  // 表。真正危险的修法有两个，W4 各钉一条：①在渲染端 slice(0,34)（截出
  // "Journal of NeuroEngineering and Reha" 这种比溢出更难发现的东西）；②自己写一份
  // 缩写表（第三份真值，必然与前两张漂移 —— CLAUDE.md 第 4 条那个三方矛盾的翻版）。
  {
    console.log('\nW. poster 刊名短名：只解析不发明，解析不出就炸');
    const { shortJournal, normKey, JOURNAL_MAX } = require('./journal-short');
    const js = fs.readFileSync(path.join(__dirname, 'journal-short.js'), 'utf8');

    ok(JOURNAL_MAX === 34, `W1: JOURNAL_MAX = ${JOURNAL_MAX}（poster.day.schema.json 的 journal.maxLength）`);

    // W2 口径互锁：journals.json 的 _comment 写明 alias 规则「小写、去括号注释、
    // 去开头 the、& 视为 and」。四条各一例，任一条被改掉这里就红。
    ok(normKey('Clinical biomechanics (Bristol, Avon)') === normKey('Clinical Biomechanics'),
      'W2: 去括号注释 —— PubMed 的 "(Bristol, Avon)" 与 RSS 的裸名同键');
    ok(normKey('The American journal of sports medicine') === normKey('American Journal of Sports Medicine'),
      'W2: 去开头 the');
    ok(normKey('Journal of Orthopaedic & Sports Physical Therapy') === normKey('Journal of orthopaedic and sports physical therapy'),
      'W2: & 视为 and ∧ 大小写无关');

    // W3：语料里真实出现过的四条，覆盖四条解析路径各一。
    for (const [full, want, via] of [
      ['Journal of NeuroEngineering and Rehabilitation', 'J NeuroEng Rehabil', 'roster'],
      ['Journal of geriatric physical therapy (2001)', 'J Geriatr Phys Ther', 'journals.json'],
      ['Pediatric physical therapy : the official publication of the Section on Pediatrics of the American Physical Therapy Association', 'Pediatr Phys Ther', 'journals.json'],
      ['Disability and rehabilitation', 'Disability and rehabilitation', 'as-is'],
    ]) {
      const r = shortJournal(full);
      ok(r.ok && r.short === want && r.via === via,
        `W3: ${full.slice(0, 44)}… → ${r.short}（${r.via}，期望 ${want}/${via}）`);
    }
    // 语料里最长的一条（179 字符），靠 " : " 截断降到 22 —— 证明副标题那步真的在跑。
    {
      const r = shortJournal('European spine journal : official publication of the European Spine Society, the European Spinal Deformity Society, and the European Section of the Cervical Spine Research Society');
      ok(r.ok && r.short === 'Eur Spine J', `W3: 179 字符的 Eur Spine J → ${r.short}`);
    }

    // W4 判别力：两种「看起来更省事」的修法必须不存在。
    ok(!/\.slice\(0,\s*JOURNAL_MAX\)/.test(js) && !/\.slice\(0,\s*34\)/.test(js) && !/substring\(0,\s*34\)/.test(js),
      'W4: journal-short.js 里没有截断 —— 截断比溢出更难发现（回退即转红）');
    {
      // 解析不出来时：ok=false ∧ short 原样返回。若有人改成「兜底截断」，这条立刻红。
      const r = shortJournal('Zzz journal of entirely fictional rehabilitation science and practice quarterly');
      ok(r.ok === false && r.via === 'unresolved' && r.short.length > JOURNAL_MAX,
        'W4: 无法解析时 ok=false 且不截断（调用方必须炸，不许静默出短名）');
    }
    ok(!/journal-abbrev\.json|journal-short\.json|journal-map\.json/.test(js),
      'W4: 没有第三张缩写表 —— 短名只来自 sources.json + journals.json（值会漂移，见 CLAUDE.md 第 4 条）');
    ok(js.includes("'sources.json'") && js.includes("'journals.json'"),
      'W4 接线：两张上游表都被读到');

    // W5（产物，挂 SKIP_ARTIFACT_ASSERTS——同 F 段理由）：最新一期的每个刊名都能
    // 解析。作用域取最新一期而不是全量：存量若有一条解不出，不该挡住无关的前端修复。
    if (process.env.SKIP_ARTIFACT_ASSERTS) {
      console.log('  ⊘ SKIP_ARTIFACT_ASSERTS=1 —— 跳过 briefs/daily 产物断言');
    } else {
      const dir = path.join(__dirname, '..', 'briefs', 'daily');
      const eds = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
        : [];
      if (!eds.length) {
        console.log('  ⊘ briefs/daily 为空（fresh clone），跳过产物断言');
      } else {
        const latest = JSON.parse(fs.readFileSync(path.join(dir, eds[eds.length - 1]), 'utf8'));
        const bad = [];
        for (const sec of latest.sections || []) {
          for (const it of sec.items || []) {
            const j = (it.journal || '').trim();
            if (j && !shortJournal(j).ok) bad.push(`${j.length}字符·${j.slice(0, 40)}`);
          }
        }
        ok(bad.length === 0,
          `W5: 最新一期（${eds[eds.length - 1].replace('.json', '')}）每个刊名都解析到 ≤${JOURNAL_MAX}`
          + (bad.length ? ` —— ${bad.slice(0, 3).join(' | ')}；跑 node scripts/journal-short.js 看全量` : ''));
      }
    }
  }

  // ── X 段：分类表 ↔ 色板 ↔ 渲染端（2026-09-17）─────────────────────────────
  // categories.js 第 3 行自称「Slug authority for the whole system」。它现在有三个
  // 下游各自抄了一份值：colors.css 的 --cat-* 与注释里的「N · Label」、
  // linkedin-daily-card.js 里硬编码的 CAT 表、以及交付包生成的 pigments.json。
  //
  // 抄第二份就会漂 —— 已经漂了：colors.css 的注释停在 'Manual & Modalities'，而
  // categories.js 早在 06-10 就是 'Manual Therapy & Modalities'。三个月没人发现，
  // 因为注释对 CI 静默；而 daily-poster 交付包的 pigments.json 正是从这条注释
  // 生成的，于是这个旧 label 原样传进了设计稿。CLAUDE.md 第 4 条（只写指针不写值，
  // 别信文件头注释）的教科书案例。
  //
  // 这里不强求「只许有一份」—— 那是重构，风险不对等（categories.js 是 ESM，
  // 卡片脚本是 CJS）。只钉住：副本里的**值**必须和上游一致，漂了就红。
  {
    console.log('\nX. 分类表 ↔ 色板 ↔ 渲染端：副本不许漂');
    const DS = path.join(__dirname, '..', 'design-system');
    const cssText = fs.readFileSync(path.join(DS, 'tokens', 'colors.css'), 'utf8');
    const catsText = fs.readFileSync(path.join(DS, 'components', 'feed', 'categories.js'), 'utf8');
    const cardText = fs.readFileSync(path.join(__dirname, 'linkedin-daily-card.js'), 'utf8');

    // categories.js 是 ESM，不能 require —— 解析源码，和 wiring.test.js 解析
    // build-bundle.js 的 FILES 同一套路（require 会执行它）。
    const parseRows = (block) => [...block.matchAll(/\{\s*id:\s*'([^']+)'[\s\S]*?\}/g)].map((m) => {
      const row = m[0];
      const f = (k) => (row.match(new RegExp(`\\b${k}:\\s*'([^']*)'`)) || [])[1];
      return { id: m[1], label: f('label'), short: f('short'), accent: f('accent') };
    });
    const CATS = parseRows(catsText.split('export const CATEGORIES')[1].split('];')[0]);
    const XCUTS = parseRows(catsText.split('export const XCUTS')[1].split('];')[0]);
    ok(CATS.length === 8 && XCUTS.length === 1,
      `X1: categories.js = 8 个专科 + 1 个横切 overlay（现在 ${CATS.length} + ${XCUTS.length}）`);

    // 顺序即索引：catIndex() 返回的是数组下标 +1，标签上的 01–08 和 poster 的
    // 巨型水印数字都读它。重排 = 静默给每个分类换号，所以顺序本身要钉死。
    ok(CATS.map((c) => c.id).join(',') === 'orthopedic,neurological,sports,pediatric,geriatric,cardiopulmonary,manual-modality,practice',
      'X1: 8 个专科的 id 顺序未变（顺序 = catIndex = 标签/海报上的 01–08）');

    const cssTokens = new Set([...cssText.matchAll(/(--cat-[a-z-]+)\s*:/g)].map((m) => m[1]));
    for (const c of [...CATS, ...XCUTS]) {
      const missing = ['', '-soft', '-ink'].filter((s) => !cssTokens.has(`--cat-${c.accent}${s}`));
      ok(missing.length === 0,
        `X2: ${c.id} 的 --cat-${c.accent}{,-soft,-ink} 都在 colors.css`
        + (missing.length ? ` —— 缺 ${missing.map((s) => `--cat-${c.accent}${s}`).join(', ')}（缺了颜色静默回落，页面上看不出是 bug）` : ''));
    }
    // 反向：色板里没有对不上任何分类的孤儿 token（删分类忘了删色 → 表开始说谎）。
    const accents = new Set([...CATS, ...XCUTS].map((c) => c.accent));
    const orphans = [...cssTokens].filter((t) => !accents.has(t.replace(/^--cat-/, '').replace(/-(soft|ink|on-pigment)$/, '')));
    ok(orphans.length === 0, `X2: colors.css 里没有孤儿 --cat-* token${orphans.length ? ` —— ${orphans.join(', ')}` : ''}`);

    // X3：注释里的「N · Label」必须等于 categories.js 的序位与 label。就是这条
    // 漂了三个月、又被交付包抄走的那一处。
    const commented = new Map([...cssText.matchAll(/--cat-([a-z]+):\s*#[0-9A-Fa-f]{6};\s*\/\*\s*(\d+)\s*·\s*([^(*]+?)\s*[(*]/g)]
      .map((m) => [m[1], { idx: m[2], label: m[3].trim() }]));
    [...CATS, ...XCUTS].forEach((c, i) => {
      const got = commented.get(c.accent);
      ok(!!got && got.label === c.label && got.idx === String(i + 1),
        `X3: colors.css 注释「${i + 1} · ${c.label}」与 categories.js 一致`
        + (got && got.label !== c.label ? ` —— 注释写的是「${got.label}」` : '')
        + (got && got.idx !== String(i + 1) ? ` —— 注释序号是 ${got.idx}` : ''));
    });

    // X4：卡片脚本硬编码的 solid 必须等于 colors.css 的 --cat-<accent>。
    // 只钉颜色不钉 label —— 卡片上用的是更短的展示名（'Sports' / 'Practice'），
    // 那是排版取舍，不是漂移；颜色对不上才是 bug（海报与网站同一分类两个颜色，
    // 恰好摧毁整个设计的前提：靠颜色认出分类）。
    const cssHex = Object.fromEntries([...cssText.matchAll(/--cat-([a-z]+):\s*(#[0-9A-Fa-f]{6});/g)].map((m) => [m[1], m[2].toUpperCase()]));
    const cardRows = [...cardText.matchAll(/'?([a-z-]+)'?:\s*\{\s*label:\s*'[^']+',\s*solid:\s*'(#[0-9A-Fa-f]{6})'/g)];
    ok(cardRows.length === CATS.length,
      `X4: linkedin-daily-card.js 的 CAT 表覆盖全部 ${CATS.length} 个专科（现在 ${cardRows.length}）`);
    const byId = Object.fromEntries([...CATS, ...XCUTS].map((c) => [c.id, c.accent]));
    for (const [, id, hex] of cardRows) {
      ok(cssHex[byId[id]] === hex.toUpperCase(),
        `X4: 卡片 ${id} = ${hex} 与 --cat-${byId[id]} 一致`
        + (cssHex[byId[id]] !== hex.toUpperCase() ? ` —— colors.css 是 ${cssHex[byId[id]]}（网站与海报会出现两个颜色）` : ''));
    }
  }

  // ── Y 段：vendor/fonts-ttf 的字重自洽（2026-09-17，daily-poster 字体前置）──────
  // 排版产物的故障方向和数据不一样：字体文件错了，satori 照读、CI 全绿、PNG 照出，
  // 只是所有字悄悄粗一档或斜了。把 500 复制一份改名成 `-400-` 是最顺手的错法，
  // 而它对一切自动检查静默 —— 发出去才有人看出来，且已经不可撤回。
  //
  // 所以这里不信文件名，直接拆 sfnt：读 OS/2.usWeightClass 与 head.macStyle 的
  // italic 位，和文件名里的 <weight>-<style> 对账。纯 Buffer 解析，不引依赖
  // （沙箱装不了 fontTools，而这段必须在每个 workflow 里都能跑）。
  {
    console.log('\nY. vendor/fonts-ttf：文件名的字重/样式 = 字体内部的字重/样式');
    const FDIR = path.join(__dirname, '..', 'vendor', 'fonts-ttf');
    const WDIR = path.join(__dirname, '..', 'vendor', 'fonts');

    // sfnt 表目录：offset 4 是表数量，12 起每 16 字节一条（tag/checksum/off/len）。
    const sfnt = (buf) => {
      const n = buf.readUInt16BE(4); const t = {};
      for (let i = 0; i < n; i++) {
        const o = 12 + i * 16;
        t[buf.toString('ascii', o, o + 4).trim()] = { off: buf.readUInt32BE(o + 8) };
      }
      return {
        // OS/2 的 usWeightClass 在表内偏移 4；head 的 macStyle 在偏移 44，bit1 = italic。
        weight: t['OS/2'] ? buf.readUInt16BE(t['OS/2'].off + 4) : null,
        italic: t.head ? !!(buf.readUInt16BE(t.head.off + 44) & 2) : null,
      };
    };

    const ttfs = fs.readdirSync(FDIR).filter((f) => f.endsWith('.ttf'));
    // 只对遵循 <family>-<subset>-<weight>-<style>.ttf 的文件对账；cadence-bupin.ttf
    // 是 4 字子集，不走这个命名（见该目录 README）。
    const named = ttfs.map((f) => [f, f.match(/-(\d{3})-(normal|italic)\.ttf$/)]).filter(([, m]) => m);
    ok(named.length >= 6, `Y1: fonts-ttf 里有 ${named.length} 个按约定命名的 ttf`);

    for (const [f, m] of named) {
      const got = sfnt(fs.readFileSync(path.join(FDIR, f)));
      const wantW = Number(m[1]); const wantI = m[2] === 'italic';
      ok(got.weight === wantW && got.italic === wantI,
        `Y2: ${f} 内部 = ${got.weight}/${got.italic ? 'italic' : 'normal'}`
        + (got.weight !== wantW || got.italic !== wantI
          ? ` —— 文件名说 ${wantW}/${m[2]}（改名冒充字重：读得出、不报错、字全粗一档）` : ''));
    }

    // Y3：每个 ttf 都能追到 ../fonts 里的 woff2 原件 —— 否则下次要重转时无源可依，
    // 而 ttf 是二进制，看不出它是从哪来的、用什么参数转的。
    const woff2 = new Set(fs.existsSync(WDIR) ? fs.readdirSync(WDIR) : []);
    const orphan = named.map(([f]) => f).filter((f) => !woff2.has(f.replace(/\.ttf$/, '.woff2')));
    ok(orphan.length === 0,
      `Y3: 每个 ttf 在 ../fonts 都有同名 woff2 原件`
      + (orphan.length ? ` —— 无源：${orphan.join(', ')}（重转时没有依据，见 fonts-ttf/README.md）` : ''));

    // Y4：卡片脚本 ff('x.ttf') 点名的文件必须真的在。改名/删文件时这条先红，
    // 而不是等 cron 里 satori 抛 ENOENT。
    const cardSrc = fs.readFileSync(path.join(__dirname, 'linkedin-daily-card.js'), 'utf8');
    const refs = [...new Set([...cardSrc.matchAll(/ff\('([^']+\.ttf)'\)/g)].map((m) => m[1]))];
    ok(refs.length > 0, `Y4: linkedin-daily-card.js 点名了 ${refs.length} 个 ttf`);
    const gone = refs.filter((f) => !ttfs.includes(f));
    ok(gone.length === 0, `Y4: 点名的 ttf 都在磁盘上${gone.length ? ` —— 缺 ${gone.join(', ')}` : ''}`);
  }

  console.log('\nZ. 原文一致性闸：策展文字里的数字 / 强证据标签必须有原文出处（2026-10-09）');
  {
    const sc = require('./source-check');
    const { curateWithClaude } = require('./news-refresh');
    // 闸的运行日志收进 LOG 而不打到 stdout：这些测试跑在每个 cron 的 npm test 步骤里，
    // 假数据的 🔎/⏭️ 行曾和生产行混在一起，grep 生产日志时读错（2026-10-10）。
    // 收起来还顺手把日志格式变成断言——那几行是人 grep 的接口，改格式要红。
    let LOG = [];
    const cwc = async (r, llm) => {
      const orig = console.log; LOG = [];
      console.log = (...a) => LOG.push(a.join(' '));
      try { return await curateWithClaude(r, llm); } finally { console.log = orig; }
    };

    // Z1 单元：合法转述不误伤（离线审计里真实出现过的三类误报）
    const src = { title: 'Elevance pays CMS $342M; Eight weeks of training', text: 'We enrolled 135,881 patients; 1,200 completed. Improvement was 35% (p<.05).' };
    const clean = { summaryZh: '支付 3.42亿美元，8 周训练，13.5 万例患者，1200 人完成，改善 35%，p<0.05' };
    ok(!sc.hasViolation(sc.checkCuratedItem(clean, src)), 'Z1: 量级换算 / 数字词 / 千分位 / 末位取整 / .05 都算有出处');
    ok(!sc.hasViolation(sc.checkCuratedItem({ summary: '71 adults and 34 patients' }, { text: 'Seventy-one adults were enrolled. Thirty four patients completed.' })),
      'Z1: 复合数字词（句首拼写 Seventy-one / Thirty four）算有出处——首个生产 run 因此误丢 2 条');
    ok(sc.checkCuratedItem({ summary: '35 patients' }, { text: 'Thirty-four patients' }).numbers.length === 1, 'Z1: 复合数字词不放宽成「近似」——35 ≠ thirty-four');

    // Z2 单元：真编造被抓（审计里的真实形态：自引评分、背景知识数字）
    const v = sc.checkCuratedItem({ curatedReason: '鉴于这是高质量系统综述（评分 85），每周 150 分钟即可' }, src);
    ok(v.numbers.map(x => x.n).join(',') === '85,150', 'Z2: 自引评分 85 与背景知识 150 被标出');
    ok(sc.checkCuratedItem({ summaryZh: '20 万例' }, src).numbers.length === 1, 'Z2: 超出取整容差的量级数（20 万 vs 135,881）被标出');

    // Z3 单元：强证据标签要原文写明；弱标签不查
    ok(sc.checkCuratedItem({ studyDesign: 'RCT' }, { title: 'A pilot study compared dry needling' }).design === 'RCT', 'Z3: 原文没写 randomized → RCT 被标出');
    ok(sc.checkCuratedItem({ studyDesign: '系统综述' }, { title: 'Mucoid degeneration of the ACL: a scoping review' }).design === '系统综述', 'Z3: scoping review 标成 系统综述 被标出');
    ok(!sc.checkCuratedItem({ studyDesign: 'RCT' }, { title: 'A randomised controlled trial of X' }).design, 'Z3: randomised（英式拼写）放行');
    ok(!sc.checkCuratedItem({ studyDesign: '观察研究' }, { title: 'Whatever' }).design, 'Z3: 弱标签不查');

    // Z4 集成：接线到 curateWithClaude（注入 llm stub，无网络）。
    // 前提：fixture 不得触发其它 repair（英文 summary / 中文 reason / 无模板腔 / 必填齐），
    // 否则它们会去调真实 callLLM。
    const raw = [{ title: 'Hip strengthening for knee OA: a randomized controlled trial', text: 'We randomized 48 patients to hip strengthening or usual care for 12 weeks.', category: 'orthopedic', source: 'JOSPT', url: 'https://e.com/a', publishedDate: '2026-10-01' }];
    const base = { index: 0, curatedScore: 80, tags: ['research', 'knee'], studyDesign: 'RCT', titleZh: '髋部力量训练治疗膝骨关节炎', summary: 'Hip strengthening improved knee OA pain in an RCT of 48 patients.', curatedReasonEn: 'Add hip work to your knee OA plans; the effect held at 12 weeks.', limitation: '单中心，随访仅 12 周。', limitationEn: 'Single centre; 12-week follow-up only.' };
    const good = { ...base, summaryZh: '一项纳入 48 例患者的 RCT 显示髋部力量训练改善膝骨关节炎疼痛。', curatedReason: '把髋部训练加进你的膝 OA 方案，12 周效果稳定。' };
    const fabricated = { ...good, summaryZh: '一项纳入 120 例患者的 RCT 显示髋部力量训练改善膝骨关节炎疼痛。' };
    const isFix = (sys) => sys.includes('事实核查编辑');
    const stub = (main, onFix) => async (sys, user) => isFix(sys) ? onFix(user) : JSON.stringify([main]);

    let fixCalls = 0;
    let out = await cwc(raw, stub(good, () => { fixCalls++; return '[]'; }));
    ok(out.length === 1 && fixCalls === 0, 'Z4: 干净条目原样通过，不触发重写调用');

    let seenUser = '';
    out = await cwc(raw, stub(fabricated, (u) => { seenUser = u; return JSON.stringify([{ index: 0, summaryZh: good.summaryZh }]); }));
    ok(seenUser.includes('数字 \\"120\\" 原文中没有'), 'Z4: 重写调用收到了具体违规（哪个数字不在原文）');
    ok(out.length === 1 && out[0].summaryZh.includes('48') && !out[0].summaryZh.includes('120'), 'Z4: 重写修好 → 保留修好的版本');

    out = await cwc(raw, stub(fabricated, () => JSON.stringify([{ index: 0, summaryZh: fabricated.summaryZh }])));
    ok(out.length === 0, 'Z4: 重写后仍有编造数字 → 丢弃');
    ok(LOG.some(l => /🔎 1 item\(s\) say things the source doesn't/.test(l)) && LOG.some(l => /⏭️  unsupported numbers dropped: summaryZh:120 — Hip/.test(l)),
      'Z4: 日志契约——🔎 与 ⏭️ unsupported numbers dropped 行（含字段:数字 — 标题）');

    out = await cwc(raw, stub(fabricated, () => JSON.stringify([{ index: 0, summaryZh: '' }])));
    ok(out.length === 0, 'Z4: 重写把必填字段清空不算修好（空字段不能冒充通过）→ 丢弃');

    out = await cwc(raw, stub(fabricated, () => { throw new Error('503'); }));
    ok(out.length === 0, 'Z4: 重写调用失败 → fail-closed 丢弃，不放行');

    // Z5 集成：标签降级而不丢
    const rawNoRandom = [{ ...raw[0], title: 'Hip strengthening for knee OA: a pilot study', text: 'Twelve weeks of hip work in 48 patients.' }];
    const sameDesign = (d) => stub({ ...good, studyDesign: d }, () => JSON.stringify([{ index: 0, studyDesign: d }]));
    out = await cwc(rawNoRandom, sameDesign('RCT'));
    ok(out.length === 1 && !('studyDesign' in out[0]), 'Z5: 原文没写随机 → RCT 标签被去掉，条目保留');
    out = await cwc(rawNoRandom, sameDesign('系统综述'));
    ok(out.length === 1 && out[0].studyDesign === '综述', 'Z5: 原文没写 systematic/meta → 系统综述 降为 综述');
    ok(LOG.some(l => /⬇️  studyDesign 系统综述 → 综述 \(source never states it\)/.test(l)), 'Z5: 日志契约——⬇️ studyDesign 行');
    out = await cwc(rawNoRandom, stub({ ...good, studyDesign: 'RCT' }, () => JSON.stringify([{ index: 0, studyDesign: 'RCT-ish' }])));
    ok(out.length === 1 && !('studyDesign' in out[0]), 'Z5: 重写给出非法标签值不被采纳');

    // ── 策展原文存档 → 私有 KV（scripts/source-archive.js，2026-10-09）──
    const sa = require('./source-archive');
    const { lastCuration } = require('./news-refresh');

    // Z6 集成：curateWithClaude 记下了模型看到的原文和闸判定（上一个 Z5 调用的状态）
    await cwc(raw, stub(fabricated, () => JSON.stringify([{ index: 0, summaryZh: good.summaryZh }])));
    const st = lastCuration();
    ok(st && st.items[0].text === raw[0].text, 'Z6: lastCuration 记下了送进 prompt 的原文 text');
    ok(st.fidelity.length === 1 && st.fidelity[0].outcome === 'fixed'
      && st.fidelity[0].before.summaryZh.includes('120') && st.fidelity[0].after.summaryZh.includes('48'),
      'Z6: 闸判定带 before/after/outcome（审计时能看到改了什么）');
    const rec = sa.buildRecord(st, { mode: 'full', provider: 'stub' }, new Date('2026-10-09T21:34:05.123Z'));
    ok(rec.items[0].text === raw[0].text && rec.final.length === 1 && rec.fidelity.length === 1, 'Z6: buildRecord 含原文 / 最终输出 / 闸判定');

    // Z7 单元：写入请求形态；未配置时不发请求、不抛
    let call = null;
    const fakeFetch = async (url, init) => { call = { url, init }; return { ok: true, text: async () => '' }; };
    const env = { CLOUDFLARE_ACCOUNT_ID: 'acct', CURATION_KV_NS: 'ns1', CURATION_KV_TOKEN: 'tok' };
    let r = await sa.putRecord(rec, env, fakeFetch, new Date('2026-10-09T21:34:05.123Z'));
    ok(r.ok && r.key === 'run/2026-10-09T21-34-05Z', 'Z7: key = run/<ISO 秒>（字典序 = 时间序）');
    ok(call.url.includes('/accounts/acct/storage/kv/namespaces/ns1/values/') && call.url.includes(`expiration_ttl=${180 * 86400}`)
      && call.init.method === 'PUT' && call.init.headers.Authorization === 'Bearer tok', 'Z7: PUT 到对的 namespace，带 TTL 与 token');
    call = null;
    r = await sa.putRecord(rec, { CLOUDFLARE_ACCOUNT_ID: 'acct' }, fakeFetch);
    ok(!r.ok && call === null && /CURATION_KV_NS/.test(r.reason), 'Z7: 缺配置 → 不发请求，返回原因（main 会打 ⚠️）');
    r = await sa.putRecord(rec, env, async () => { throw new Error('ECONNRESET'); });
    ok(!r.ok && /ECONNRESET/.test(r.reason), 'Z7: 网络失败不抛（存档是旁路，不能拖垮刷新）');

    // Z8 接线：「写好了但没接上」是这个仓库的头号故障类——静态钉住两端
    const nr = fs.readFileSync(path.join(__dirname, 'news-refresh.js'), 'utf8');
    const iCurate = nr.indexOf('const curated = await curateWithClaude(unique)');
    const iPut = nr.indexOf('sourceArchive.putRecord(');
    ok(iCurate > 0 && iPut > iCurate && iPut - iCurate < 800, 'Z8: main() 在策展之后紧接着写存档');
    const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'refresh.yml'), 'utf8');
    const step = wf.slice(wf.indexOf('- name: Run PT news refresh'), wf.indexOf('run: node scripts/news-refresh.js'));
    ok(['CLOUDFLARE_ACCOUNT_ID', 'CURATION_KV_NS', 'CURATION_KV_TOKEN'].every((k) => new RegExp(`^\\s+${k}:\\s*\\$\\{\\{`, 'm').test(step)),  // 只认未注释的行（子串匹配曾被 #注释 骗过）
      'Z8: refresh.yml 的 news-refresh 步骤传了三个 KV 变量');

    // Z9 隐私：存档里是出版社摘要 / 新闻正文全文，必须没有公开路径
    const wr = fs.readFileSync(path.join(__dirname, '..', 'wrangler.jsonc'), 'utf8');
    const wk = fs.readFileSync(path.join(__dirname, '..', 'worker.js'), 'utf8');
    ok(!/CURATION/i.test(wr) && !/CURATION/i.test(wk), 'Z9: 存档 namespace 不绑定 worker（无公开路由）');
    const gi = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
    const ai = fs.readFileSync(path.join(__dirname, '..', '.assetsignore'), 'utf8');
    ok(/^\.cache-source-archive\/$/m.test(gi) && /^\.cache-source-archive\/$/m.test(ai), 'Z9: 本地全文缓存 .gitignore + .assetsignore 双挡');
    const pull = require('./source-archive-pull');
    const a = pull.auditRecords([rec, { ...rec, runAt: '2026-10-10T01:00:00Z', final: [{ ...rec.final[0], summaryZh: '纳入 999 例' }] }]);
    ok(a.runs === 2 && a.outcomes.fixed === 2 && a.leaks.length === 1, 'Z9: auditRecords 统计判定，并用真实原文抓出入库泄漏');
  }

  console.log('\nAA. limitation 语言兜底：中文字段不得是英文（2026-10-10 审计：feed 15/59 条）');
  {
    const { curateWithClaude, repairChineseLimitations } = require('./news-refresh');
    const quiet = async (fn) => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };
    const EN = 'Single-centre trial with a 6-week follow-up.';

    // AA1 单元：审计里的真实形态——同一句英文填进两个字段
    let items = [{ limitation: EN, limitationEn: EN }, { limitation: '单中心，随访 6 周。', limitationEn: EN }, { limitation: '', limitationEn: '' }];
    let calls = 0;
    await quiet(() => repairChineseLimitations(items, async (sys, user) => { calls++; return JSON.stringify([{ index: 0, limitation: '单中心试验，随访仅 6 周。' }]); }));
    ok(items[0].limitation === '单中心试验，随访仅 6 周。' && items[0].limitationEn === EN, 'AA1: 英文 limitation 译成中文，limitationEn 保留英文');
    ok(items[1].limitation === '单中心，随访 6 周。' && items[2].limitation === '' && calls === 1, 'AA1: 已是中文 / 空的不动，只发一次调用');

    // AA2 单元：limitationEn 为空时先保住英文；修不好（返回英文 / 调用失败）保持原样不丢
    items = [{ limitation: EN, limitationEn: '' }];
    await quiet(() => repairChineseLimitations(items, async () => JSON.stringify([{ index: 0, limitation: 'still English' }])));
    ok(items[0].limitationEn === EN && items[0].limitation === EN, 'AA2: 空 limitationEn 先被补上英文；返回非中文不采纳');
    items = [{ limitation: EN, limitationEn: EN }];
    await quiet(() => repairChineseLimitations(items, async () => { throw new Error('503'); }));
    ok(items[0].limitation === EN, 'AA2: 调用失败不抛、不清空（英文总比丢掉局限好）');

    // AA3 集成：接进了 curateWithClaude（「写好了但没接上」守卫）
    const raw = [{ title: 'Hip strengthening for knee OA: a randomized controlled trial', text: 'We randomized 48 patients for 6 weeks. Single-centre trial.', category: 'orthopedic', source: 'JOSPT', url: 'https://e.com/b', publishedDate: '2026-10-01' }];
    const main = { index: 0, curatedScore: 80, tags: ['research', 'knee'], studyDesign: 'RCT', titleZh: '髋部力量训练治疗膝骨关节炎', summary: 'Hip strengthening helped knee OA in an RCT of 48 patients.', summaryZh: '一项纳入 48 例患者的 RCT 显示髋部训练有效。', curatedReason: '把髋部训练加进你的膝 OA 方案。', curatedReasonEn: 'Add hip work to your knee OA plans.', limitation: EN, limitationEn: EN };
    const out = await quiet(() => curateWithClaude(raw, async (sys) => sys.includes('limitation（研究局限）本应是中文')
      ? JSON.stringify([{ index: 0, limitation: '单中心试验，随访仅 6 周。' }]) : JSON.stringify([main])));
    ok(out.length === 1 && out[0].limitation === '单中心试验，随访仅 6 周。' && out[0].limitationEn === EN, 'AA3: curateWithClaude 输出的 limitation 是中文');
  }

  console.log('\nAB. 写库前双语 take 闸：EN take 不完整的条目修不好就不进 news.json（2026-10-14 S5 自锁）');
  {
    const { enforceBilingualTakes, REASON_EN_REQUIRED_SINCE, isReasonIncomplete } = require('./news-refresh');
    const quiet = async (fn) => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };
    const mk = (id, en, seen = '2026-10-08T01:08:24.413Z') => ({ id, title: id, firstSeen: seen, summary: 's', curatedScore: 75,
      curatedReason: '澳大利亚的同行请注意注册更新。', curatedReasonEn: en });
    const LEAK = 'Renew promptly to avoid impacting your professional资格.'; // 10-13 线上原文形态

    // AB1 单元：修得好 → 留下且已修；修不好 → 丢；作用域外 / 本来完整 → 不动
    let items = [mk('fixable', LEAK), mk('hopeless', ''), mk('old', LEAK, '2026-08-20T00:00:00Z'), mk('fine', 'Renew now.')];
    let calls = 0, sent = 0;
    const out = await quiet(() => enforceBilingualTakes(items, async (sys, user) => {
      calls++; sent = (user.match(/"index"/g) || []).length;
      return JSON.stringify([{ index: 0, curatedReason: '澳大利亚的同行请尽快完成注册更新。', curatedReasonEn: 'Renew your Ahpra registration before the deadline.' }]);
    }));
    ok(out.map((i) => i.id).join(',') === 'fixable,old,fine', 'AB1: 修好的留下、修不好的丢掉、作用域外与完整的不动');
    ok(!isReasonIncomplete(out[0]) && out[0].curatedReasonEn === 'Renew your Ahpra registration before the deadline.', 'AB1: 留下的那条 EN take 已是干净英文');
    ok(calls === 1 && sent === 2, 'AB1: 只把作用域内的 2 条不完整条目送去重写，一次调用');

    // AB2 fail-closed：重写调用抛错不拖垮刷新，不完整的照样丢
    items = [mk('a', LEAK), mk('b', 'Fine.')];
    const out2 = await quiet(() => enforceBilingualTakes(items, async () => { throw new Error('503'); }));
    ok(out2.length === 1 && out2[0].id === 'b', 'AB2: 调用失败 → 不抛，不完整条目丢弃（宁缺不错）');

    // AB3 全干净时不调用 LLM、原数组原样返回
    items = [mk('c', 'Fine.')];
    let called = false;
    const out3 = await enforceBilingualTakes(items, async () => { called = true; return '[]'; });
    ok(out3 === items && !called, 'AB3: 全部完整 → 不调用 LLM，原样返回');

    // AB4 接线：main() 在 hotTopics 与写 news.json 之前过闸（「写好了没接上」守卫）
    const src = fs.readFileSync(path.join(__dirname, 'news-refresh.js'), 'utf8');
    const iGate = src.indexOf('merged = await enforceBilingualTakes(merged)');
    const iHot = src.indexOf('computeHotTopicsEmbed(merged');
    const iWrite = src.indexOf('fs.writeFileSync(NEWS_PATH');
    ok(iGate > 0 && iGate < iHot && iGate < iWrite, 'AB4 接线：main() 在 hotTopics / 写 news.json 之前调用 enforceBilingualTakes(merged)');
    // AB5 作用域互锁：闸的作用域 = S5 断言的作用域（不等就会重现「断言比修复宽」的自锁）
    const s5 = (fs.readFileSync(__filename, 'utf8').match(/const S_SHIPPED = '([\d-]+)'/) || [])[1];
    ok(s5 && s5 === REASON_EN_REQUIRED_SINCE, `AB5: 闸作用域（${REASON_EN_REQUIRED_SINCE}）= S5 作用域（${s5}）`);
  }

  // ── AC 段：分享卡索引（2026-11-15，Cloudflare 免费版 10ms CPU 超限 100+/天）──
  // 事故：worker.js 对 /?item=<id> 逐个 JSON.parse news.json + 全部 archive 月份
  // （~4MB），Googlebot 爬 sitemap 里 ~1750 条 permalink 时每天超时 100+ 次（1102）。
  // 现在 deploy.yml 部署前跑 build-og-index.js 生成 og/<shard>.json，worker 只读一片。
  // 守三件事：①两份 ogShard 一致（不一致 = 每条都查不到，静默退回通用卡片）；
  // ②接线：deploy.yml 在 wrangler deploy 之前生成；worker 不再扫 archive；
  // ③索引覆盖全部条目且单片足够小。
  {
    console.log('\nAC. 分享卡索引：worker ↔ 构建脚本 分片一致 + 接线 + 覆盖');
    const og = require('./build-og-index');
    const wk = fs.readFileSync(path.join(__dirname, '..', 'worker.js'), 'utf8');
    const fnSrc = (wk.match(/function ogShard\(id\) \{[\s\S]*?\n\}/) || [])[0];
    ok(!!fnSrc, 'AC1: worker.js 定义了 ogShard()');
    const wShard = new Function(`${fnSrc}; return ogShard;`)();
    const root = path.join(__dirname, '..');
    const ids = fs.existsSync(path.join(root, 'news.json')) ? [...og.collectItems(root).keys()] : [];
    const sample = ids.length ? ids : ['a', 'pubmed-12345', '中文-id', 'x.y-z_9'];
    ok(sample.every((id) => wShard(id) === og.ogShard(id)), `AC1: 两份 ogShard 对 ${sample.length} 个 id 结果一致`);
    ok(!/archive\//.test(wk.slice(wk.indexOf('function ogShard'), wk.indexOf('// Daily-brief permalink meta'))),
      'AC2: worker 的条目查找不再逐月扫 archive（回退即转红）');
    const dep = fs.readFileSync(path.join(root, '.github', 'workflows', 'deploy.yml'), 'utf8');
    const iB = dep.indexOf('node scripts/build-og-index.js'), iD = dep.indexOf('wrangler@');
    ok(iB > 0 && iB < iD, 'AC2 接线：deploy.yml 在 wrangler deploy 之前生成 og/');
    if (ids.length) {
      const sh = Object.values(og.buildShards(root));
      const n = sh.reduce((a, m) => a + Object.keys(m).length, 0);
      ok(n === ids.length, `AC3: 索引覆盖全部 ${ids.length} 条`);
      const maxKB = Math.max(...sh.map((m) => Buffer.byteLength(JSON.stringify(m)))) / 1024;
      ok(maxKB < 200, `AC3: 最大分片 ${maxKB.toFixed(0)}KB < 200KB（超了就该加分片数）`);
    }
  }

  console.log(`\n✅ all ${passed} assertions passed`);
}

run().catch((e) => { console.error('\n❌ FAIL:', e.message); process.exit(1); });
