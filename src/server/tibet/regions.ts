/**
 * 地市归属：按内容里出现的地名、县区、景区、节庆判断说的是西藏哪个地市。
 *
 * 内置地名表整理自《西藏文旅舆情监测关键词库》的「行政区划」「县级行政区补录」「产品·景区·线路词」「地市别称」等表，
 * 可在「西藏专项设置 → 地市词表」里补充（景区、乡镇、村、别称），关键词库里标了所在地市的词也会用上。
 *
 * 规则：
 *   1. 标题里的地名权重 5，摘要 2，正文 1（每个字段每个词最多计 5 次）；
 *   2. 长词优先：「纳木错圣象天门」整体算那曲，不再把其中的「纳木错」算给拉萨；
 *   3. 只提到一个地市 → 该地市；提到多个 → 得分最高的（最高分不到第二名两倍且涉及 3 个以上地市时算「全域」）；
 *   4. 一个地市都没提到、但说的是西藏（西藏、进藏、冬游西藏……）→「全域」；什么都没提到 → null。
 * 「阿里」单独出现时排除阿里巴巴、阿里云、阿里山、外国人名（穆罕默德·阿里），而且要同时提到别的西藏地名才算；
 * 「贡嘎」只认「贡嘎县」（贡嘎雪山在四川）。
 */
import { AhoCorasick, type AcPattern } from "../lib/ac.ts";
import { compileTerm, normText } from "../lib/text.ts";
import { REGIONS, type Region, type RegionTag } from "../../shared/types.ts";

/** 内置地名表（地名、县区、景区、寺庙、节庆、交通节点、外文名） */
export const BUILTIN_REGION_TERMS: Record<Region, string[]> = {
  拉萨: [
    "拉萨", "拉萨市", "Lhasa", "拉萨城关区", "当雄", "当雄县", "林周县", "墨竹工卡", "尼木县", "曲水县", "达孜区", "堆龙德庆", "堆龙",
    "布达拉宫", "布宫", "Potala", "大昭寺", "觉康", "Jokhang", "罗布林卡", "八廓街", "八角街", "色拉寺", "哲蚌寺", "甘丹寺", "药王山",
    "宗角禄康", "纳木错", "纳木措", "Namtso", "纳木错扎西岛", "扎西半岛", "尼木吞巴", "吞巴", "思金拉措", "拉鲁湿地", "慈觉林",
    "文成公主藏文化风情园", "羊八井", "德仲温泉", "拉萨站", "拉萨西站", "功德林天街", "天海夜市", "光明港琼甜茶馆", "牦牛博物馆", "西藏博物馆",
    "雪顿节", "哲蚌寺展佛", "冲赛康", "仓姑寺", "楚布寺", "热振寺", "直贡梯寺",
  ],
  日喀则: [
    "日喀则", "日喀则市", "Shigatse", "后藏", "桑珠孜", "定日县", "定日地震", "江孜", "萨迦", "亚东县", "亚东口岸", "吉隆县", "吉隆镇", "吉隆口岸", "聂拉木", "南木林", "拉孜",
    "昂仁", "谢通门", "白朗县", "仁布县", "康马县", "定结县", "仲巴县", "萨嘎县", "岗巴县", "珠峰", "珠穆朗玛", "珠穆朗玛峰", "珠峰大本营",
    "Everest", "EBC", "绒布寺", "扎什伦布寺", "萨迦寺", "白居寺", "宗山古堡", "卡若拉冰川", "多情错", "奇林峡", "嘎玛沟", "希夏邦马",
    "珠峰文化旅游节", "达玛节", "吉隆沟", "日喀则和平机场", "日喀则站", "拉日铁路", "S515", "珠峰路", "珠峰景区", "珠峰小镇", "加乌拉山口",
    "帕羊", "佩枯错",
  ],
  昌都: [
    "昌都", "昌都市", "Chamdo", "卡若区", "江达县", "贡觉县", "类乌齐", "丁青县", "察雅县", "八宿", "左贡", "芒康", "洛隆县", "边坝", "强巴林寺",
    "芒康古盐田", "古盐田", "千年古盐田", "芒康盐井", "然乌", "然乌湖", "来古冰川", "然乌—来古冰川群", "三色湖", "边坝冰洞", "东达山",
    "怒江72拐", "怒江七十二拐", "业拉山", "邦达机场", "昌都邦达机场", "三江茶马文化艺术节", "孜珠寺", "达纳普", "觉巴山",
  ],
  林芝: [
    "林芝", "林芝市", "Nyingchi", "工布地区", "西藏江南", "巴宜", "工布江达", "米林", "波密", "察隅", "墨脱", "朗县", "巴松措", "巴松错",
    "雅鲁藏布大峡谷", "雅鲁藏布江大峡谷", "鲁朗", "鲁朗林海", "南迦巴瓦", "苯日神山", "卡定沟", "米堆冰川", "雅尼湿地", "尼洋河",
    "桃花沟", "嘎拉村", "索松村", "结巴村", "玉松岛", "佛掌沙丘", "派镇", "错高乡", "易贡", "嘎隆拉", "世界柏树王", "林芝桃花节",
    "工布新年", "林芝米林机场", "米林机场", "林芝站", "色季拉山", "派墨公路", "扎墨公路", "墨脱公路", "达林村", "冬游墨脱", "嘎朗村",
    "秀巴古堡", "措木及日", "南伊沟",
  ],
  山南: [
    "山南", "山南市", "Shannan", "雅砻", "乃东", "浪卡子", "隆子县", "错那市", "错那县", "洛扎", "扎囊", "贡嘎县", "桑日县", "琼结", "曲松县", "措美县",
    "加查县", "羊卓雍措", "羊卓雍错", "羊湖", "Yamdrok", "桑耶寺", "雍布拉康", "藏王墓", "普莫雍错", "昌珠寺", "勒布沟", "崇巴雍错", "玉麦",
    "岗布沟", "卡久寺", "库拉岗日", "拉姆拉错", "雅砻文化旅游节", "措玉村",
  ],
  那曲: [
    "那曲", "那曲市", "Nagqu", "色尼区", "安多县", "尼玛县", "双湖县", "班戈县", "嘉黎", "比如县", "聂荣县", "申扎县", "索县", "巴青县", "萨普神山",
    "萨普", "萨木措", "色林错", "当惹雍错", "羌塘", "圣象天门", "纳木错圣象天门", "纳木措圣象天门", "恰青赛马节", "那曲站", "那曲机场",
    "唐古拉山口", "藏北",
  ],
  阿里: [
    "阿里地区", "Ngari", "藏西", "天上阿里", "普兰县", "札达", "日土县", "噶尔县", "革吉", "改则县", "措勤县", "冈仁波齐", "Kailash", "玛旁雍错",
    "玛旁雍措", "冈仁波齐—玛旁雍错", "古格", "古格王朝", "札达土林", "托林寺", "班公错", "班公湖", "狮泉河", "阿里昆莎机场", "扎布耶",
    "阿里大北线", "阿里大环线", "阿里环线", "暗夜公园", "象雄文化旅游节", "拉昂错", "大断崖", "阿里博物馆", "神山圣湖",
  ],
};

/** 说的是西藏整体（没提到具体地市时算「全域」） */
export const TIBET_WIDE_TERMS = ["西藏", "西藏自治区", "Tibet", "进藏", "入藏", "赴藏", "冬游西藏", "雪域高原", "西藏文旅", "全区文旅", "藏历新年"];

/** 「阿里」后面跟这些字时不是阿里地区 */
const ALI_NOT = /^(巴巴|云|健康|妈妈|影业|拍卖|国际|速卖通|旅行|系|集团|员工|股价|股份|音乐|体育|大文娱|邮箱|钉钉|山|郎|小号|达摩院|飞猪|高德|本地生活|P\d)/;

const FIELD_WEIGHT = [5, 2, 1];
const PER_TERM_CAP = 5;

type Gazetteer = { ac: AhoCorasick; region: (Region | "*")[]; ali: number[] };

let cache: { obj: object; key: string; gaz: Gazetteer } | null = null;

function build(extra: Partial<Record<Region, string[]>>): Gazetteer {
  const patterns: AcPattern[] = [];
  const region: (Region | "*")[] = [];
  const seen = new Set<string>();
  const add = (raw: string, r: Region | "*") => {
    const t = compileTerm(raw.replace(/\*$/, ""));
    if (!t || t.norm.length < 2) return;
    const key = `${t.norm}|${r}`;
    if (seen.has(key)) return;
    seen.add(key);
    patterns.push(t);
    region.push(r);
  };
  for (const r of REGIONS) {
    for (const term of BUILTIN_REGION_TERMS[r]) add(term, r);
    for (const term of extra[r] ?? []) add(term, r);
  }
  for (const term of TIBET_WIDE_TERMS) add(term, "*");
  // 单独的「阿里」：命中后再看后面跟的字
  const ali = patterns.length;
  patterns.push({ norm: "阿里", leftBoundary: false, rightBoundary: false });
  region.push("阿里");
  return { ac: new AhoCorasick(patterns), region, ali: [ali] };
}

function gazetteer(extra: Partial<Record<Region, string[]>>): Gazetteer {
  // 标注时传进来的是同一个对象（设置不变就不变），先按对象判断，不用每条内容都序列化一遍
  if (cache?.obj === extra) return cache.gaz;
  const key = JSON.stringify(extra);
  if (cache?.key !== key) cache = { obj: extra, key, gaz: build(extra) };
  else cache.obj = extra;
  return cache.gaz;
}

export type RegionResult = { region: RegionTag | null; regions: Region[]; scores: Partial<Record<Region, number>> };

/** 判断一条内容的地市。extra：自定义地市词（设置里的、关键词库里标了地市的） */
export function detectRegions(doc: { title: string; summary?: string | null; content?: string | null }, extra: Partial<Record<Region, string[]>> = {}): RegionResult {
  const gaz = gazetteer(extra);
  const fields = [normText(doc.title), normText(doc.summary ?? ""), normText((doc.content ?? "").slice(0, 20_000))];
  const scores: Partial<Record<Region, number>> = {};
  const firstAt: Partial<Record<Region, number>> = {};
  let wide = false;
  let offset = 0;
  // 单独的「阿里」先放一边：只有同时还提到别的西藏地名时才算阿里地区（「穆罕默德·阿里」之类的人名不算）
  const ali: { weight: number; at: number }[] = [];
  fields.forEach((text, fi) => {
    if (!text) return;
    const hits: { index: number; start: number; end: number }[] = [];
    gaz.ac.scan(text, (index, start, end) => {
      hits.push({ index, start, end });
    });
    // 长词优先，重叠的短词不再计
    hits.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
    const taken: [number, number][] = [];
    const perTerm = new Map<number, number>();
    for (const h of hits) {
      if (taken.some(([s, e]) => h.start < e && h.end > s)) continue;
      if (gaz.ali.includes(h.index)) {
        if (ALI_NOT.test(text.slice(h.end, h.end + 4)) || /[·•・.]/.test(text[h.start - 1] ?? "") || /[·•・.]/.test(text[h.end] ?? "")) continue;
        taken.push([h.start, h.end]);
        if (ali.length < PER_TERM_CAP) ali.push({ weight: FIELD_WEIGHT[fi]!, at: offset + h.start });
        continue;
      }
      taken.push([h.start, h.end]);
      const r = gaz.region[h.index]!;
      if (r === "*") {
        wide = true;
        continue;
      }
      const n = (perTerm.get(h.index) ?? 0) + 1;
      perTerm.set(h.index, n);
      if (n > PER_TERM_CAP) continue;
      scores[r] = (scores[r] ?? 0) + FIELD_WEIGHT[fi]!;
      const at = offset + h.start;
      if (firstAt[r] === undefined || at < firstAt[r]!) firstAt[r] = at;
    }
    offset += text.length + 1;
  });
  if (ali.length && (wide || Object.keys(scores).length)) {
    for (const a of ali) {
      scores.阿里 = (scores.阿里 ?? 0) + a.weight;
      if (firstAt.阿里 === undefined || a.at < firstAt.阿里) firstAt.阿里 = a.at;
    }
  }
  const ranked = (Object.keys(scores) as Region[]).sort((a, b) => scores[b]! - scores[a]! || firstAt[a]! - firstAt[b]!);
  const regions = REGIONS.filter((r) => scores[r]);
  if (!ranked.length) return { region: wide ? "全域" : null, regions: [], scores };
  const top = ranked[0]!;
  const second = ranked[1];
  if (ranked.length >= 3 && second && scores[top]! < scores[second]! * 2) return { region: "全域", regions, scores };
  return { region: top, regions, scores };
}
