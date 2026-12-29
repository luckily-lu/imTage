export const FLAT_TAG_CATEGORIES = [
  '角色作品',
  '人物属性',
  '非人生物',
  '动作姿势',
  '身体部位',
  '性癖题材',
  '重口猎奇',
  '服装服饰',
  '物品道具',
  '场景场所',
  '画面构图',
  '元信息',
] as const

export type FlatTagCategory = (typeof FLAT_TAG_CATEGORIES)[number]

export const VIEWER_TAG_CATEGORY_ORDER = [
  '人工标签',
  ...FLAT_TAG_CATEGORIES,
  '其他',
] as const

/** Exact 13 visual categories fixed on the far-right rail in Local Tag Browse (matching D:\桌面\标签分类.txt) */
export const LOCAL_TAG_RAIL_CATEGORIES = [
  '人工标签',
  ...FLAT_TAG_CATEGORIES,
] as const

/** Matching 13 visual categories fixed on the far-right rail in Online Tag Browse (收藏标签 + 12 flat categories) */
export const ONLINE_TAG_RAIL_CATEGORIES = [
  '收藏标签',
  ...FLAT_TAG_CATEGORIES,
] as const

const LEGACY_CATEGORY_MAP: Record<string, FlatTagCategory> = {
  角色作品: '角色作品',
  角色与作品: '角色作品',
  角色: '角色作品',
  作品: '角色作品',
  画师: '角色作品',
  社团: '角色作品',
  人物属性: '人物属性',
  外貌与神态: '人物属性',
  非人生物: '非人生物',
  动作姿势: '动作姿势',
  姿态与动作: '动作姿势',
  身体部位: '身体部位',
  性癖题材: '性癖题材',
  性癖与题材: '性癖题材',
  性行为: '性癖题材',
  性交体位: '性癖题材',
  调教与束缚: '性癖题材',
  配对与关系: '性癖题材',
  裸露: '性癖题材',
  重口猎奇: '重口猎奇',
  服装服饰: '服装服饰',
  贴身与制服: '服装服饰',
  日常服装: '服装服饰',
  物品道具: '物品道具',
  场景场所: '场景场所',
  场景与物品: '场景场所',
  画面构图: '画面构图',
  构图与画面: '画面构图',
  元信息: '元信息',
  元数据: '元信息',
}

export function normalizeFlatCategory(raw?: string | null): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return '其他'
  return LEGACY_CATEGORY_MAP[trimmed] || (trimmed === '其他' ? '其他' : trimmed)
}

/**
 * Pools of well-known representative tags per flat category used to resolve fresh
 * session-random cover art in Online mode's 13-category column on every app restart.
 */
export const ONLINE_CATEGORY_REPRESENTATIVE_TAGS: Record<
  FlatTagCategory,
  Array<{ id: string; raw: string; name: string }>
> = {
  角色作品: [
    { id: 'hatsune_miku', raw: 'hatsune_miku', name: '初音未来' },
    { id: 'genshin_impact', raw: 'genshin_impact', name: '原神' },
    { id: 'blue_archive', raw: 'blue_archive', name: '蔚蓝档案' },
    { id: 'honkai:_star_rail', raw: 'honkai:_star_rail', name: '崩坏：星穹铁道' },
    { id: 'touhou', raw: 'touhou', name: '东方Project' },
  ],
  人物属性: [
    { id: 'long_hair', raw: 'long_hair', name: '长发' },
    { id: 'silver_hair', raw: 'silver_hair', name: '银发' },
    { id: 'twintails', raw: 'twintails', name: '双马尾' },
    { id: 'blush', raw: 'blush', name: '脸红' },
    { id: 'short_hair', raw: 'short_hair', name: '短发' },
  ],
  非人生物: [
    { id: 'cat_ears', raw: 'cat_ears', name: '猫耳' },
    { id: 'fox_ears', raw: 'fox_ears', name: '狐耳' },
    { id: 'angel_wings', raw: 'angel_wings', name: '天使翼' },
    { id: 'tail', raw: 'tail', name: '尾巴' },
    { id: 'cat', raw: 'cat', name: '猫' },
  ],
  动作姿势: [
    { id: 'sitting', raw: 'sitting', name: '坐姿' },
    { id: 'lying', raw: 'lying', name: '躺姿' },
    { id: 'standing', raw: 'standing', name: '站立' },
    { id: 'peace_sign', raw: 'peace_sign', name: '比耶' },
    { id: 'stretching', raw: 'stretching', name: '伸懒腰' },
  ],
  身体部位: [
    { id: 'bare_shoulders', raw: 'bare_shoulders', name: '裸肩' },
    { id: 'thighs', raw: 'thighs', name: '大腿' },
    { id: 'midriff', raw: 'midriff', name: '露腰' },
    { id: 'collarbone', raw: 'collarbone', name: '锁骨' },
    { id: 'feet', raw: 'feet', name: '足部' },
  ],
  性癖题材: [
    { id: 'swimsuit', raw: 'swimsuit', name: '泳装' },
    { id: 'lingerie', raw: 'lingerie', name: '内衣' },
    { id: 'bunny_girl', raw: 'bunny_girl', name: '兔女郎' },
    { id: 'maid', raw: 'maid', name: '女仆' },
    { id: 'thighhighs', raw: 'thighhighs', name: '过膝袜' },
  ],
  重口猎奇: [
    { id: 'blood', raw: 'blood', name: '血液' },
    { id: 'bandages', raw: 'bandages', name: '绷带' },
    { id: 'scar', raw: 'scar', name: '伤疤' },
    { id: 'chains', raw: 'chains', name: '锁链' },
  ],
  服装服饰: [
    { id: 'school_uniform', raw: 'school_uniform', name: '校服' },
    { id: 'dress', raw: 'dress', name: '连衣裙' },
    { id: 'hoodie', raw: 'hoodie', name: '卫衣' },
    { id: 'kimono', raw: 'kimono', name: '和服' },
    { id: 'jacket', raw: 'jacket', name: '夹克' },
  ],
  物品道具: [
    { id: 'sword', raw: 'sword', name: '剑' },
    { id: 'flower', raw: 'flower', name: '花朵' },
    { id: 'umbrella', raw: 'umbrella', name: '雨伞' },
    { id: 'book', raw: 'book', name: '书本' },
    { id: 'guitar', raw: 'guitar', name: '吉他' },
  ],
  场景场所: [
    { id: 'outdoors', raw: 'outdoors', name: '户外' },
    { id: 'sky', raw: 'sky', name: '天空' },
    { id: 'bedroom', raw: 'bedroom', name: '卧室' },
    { id: 'beach', raw: 'beach', name: '海滩' },
    { id: 'night', raw: 'night', name: '夜晚' },
  ],
  画面构图: [
    { id: 'looking_at_viewer', raw: 'looking_at_viewer', name: '看向观者' },
    { id: 'depth_of_field', raw: 'depth_of_field', name: '景深' },
    { id: 'cowboy_shot', raw: 'cowboy_shot', name: '七分身' },
    { id: 'from_above', raw: 'from_above', name: '俯视' },
    { id: 'close-up', raw: 'close-up', name: '特写' },
  ],
  元信息: [
    { id: 'highres', raw: 'highres', name: '高分辨率' },
    { id: 'absurdres', raw: 'absurdres', name: '超高分辨率' },
    { id: 'official_art', raw: 'official_art', name: '官方图' },
    { id: 'monochrome', raw: 'monochrome', name: '单色' },
  ],
}
