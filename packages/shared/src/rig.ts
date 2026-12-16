/**
 * sitcom_biped_v1: the one rig template every Phase 1 character uses.
 * Draw mode draws each part on its own layer inside its guide box; the
 * auto-rigger binds parts to bones by name. Coordinates are on a 1024 x 1024
 * front-view canvas.
 */
export interface RigPart {
  id: string;
  label: string;
  /** Guide box drawn faintly on the canvas: x, y, width, height. */
  guide: [number, number, number, number];
  /** Bone the part is bound to. */
  bone: string;
  /** Drawing order, back to front. */
  z: number;
  required: boolean;
}

export const RIG_TEMPLATE_ID = 'sitcom_biped_v1';

/** Body types the creator can pick. Each maps to rig proportions and a prompt phrase. */
export type BodyTypeId = 'man' | 'woman' | 'young_man' | 'young_woman' | 'teen_boy' | 'teen_girl' | 'boy' | 'girl';

export interface BodyType {
  id: BodyTypeId;
  label: string;
  ageGroup: 'child' | 'teen' | 'young_adult' | 'adult';
  /** Rig template id the auto-rigger uses. */
  template: string;
  /** Head height as a share of total height. */
  headRatio: number;
  /** Example description for the starter preset. */
  example: string;
}

export const BODY_TYPES: BodyType[] = [
  { id: 'man', label: 'Man', ageGroup: 'adult', template: 'tf_adult_v1', headRatio: 0.3,
    example: 'A tall, lazy dad in his 40s with a round belly, stubble, a teal polo shirt and a goofy grin' },
  { id: 'woman', label: 'Woman', ageGroup: 'adult', template: 'tf_adult_v1', headRatio: 0.3,
    example: 'A sharp-witted mom in her late 30s with curly auburn hair in a messy bun, a mustard cardigan and reading glasses pushed up on her head' },
  { id: 'young_man', label: 'Young man', ageGroup: 'young_adult', template: 'tf_young_adult_v1', headRatio: 0.3,
    example: 'A lanky 23-year-old barista with a shaggy undercut, a plum hoodie, ripped jeans and an over-confident smirk' },
  { id: 'young_woman', label: 'Young woman', ageGroup: 'young_adult', template: 'tf_young_adult_v1', headRatio: 0.3,
    example: 'A 21-year-old college student with long box braids, a coral bomber jacket, oversized headphones and a deadpan stare' },
  { id: 'teen_boy', label: 'Teen boy', ageGroup: 'teen', template: 'tf_teen_v1', headRatio: 0.33,
    example: 'A 14-year-old skateboarder with a buzz cut, braces, a baggy teal t-shirt and scabbed knees' },
  { id: 'teen_girl', label: 'Teen girl', ageGroup: 'teen', template: 'tf_teen_v1', headRatio: 0.33,
    example: 'A 15-year-old overachiever with a high ponytail, a plum blazer covered in club badges and a clipboard' },
  { id: 'boy', label: 'Boy', ageGroup: 'child', template: 'tf_child_v1', headRatio: 0.4,
    example: 'A 7-year-old with wild red curls, freckles, a dinosaur t-shirt, mismatched socks and a gap-toothed grin' },
  { id: 'girl', label: 'Girl', ageGroup: 'child', template: 'tf_child_v1', headRatio: 0.4,
    example: 'A 6-year-old with two puffy pigtails, round cheeks, a mustard raincoat, rain boots and a mischievous look' },
];

export const bodyType = (id: string | null | undefined): BodyType => BODY_TYPES.find((b) => b.id === id) ?? BODY_TYPES[0]!;

/**
 * Builds draw-mode guide boxes for a body type on the 1024 canvas. The figure
 * stands on y = 960; its height shrinks for children and the head grows with
 * headRatio, so a child's guides have a bigger head and shorter limbs.
 */
export function rigParts(bt: BodyType): RigPart[] {
  const feet = 960;
  const height = { adult: 880, young_adult: 870, teen: 800, child: 640 }[bt.ageGroup];
  const top = feet - height;
  const headH = Math.round(height * bt.headRatio);
  const headW = Math.round(headH * 0.9);
  const cx = 512;
  const torsoTop = top + headH - 10;
  const legLen = Math.round((height - headH) * (bt.ageGroup === 'child' ? 0.42 : 0.5));
  const torsoH = feet - legLen - torsoTop;
  const torsoW = Math.round(headW * (bt.ageGroup === 'child' ? 1.05 : 1.15));
  const armW = Math.round(torsoW * 0.35);
  const armH = Math.round(torsoH * 0.95);
  const handH = Math.round(headH * 0.35);
  const legW = Math.round(torsoW * 0.36);
  const box = (x: number, y: number, w: number, h: number): [number, number, number, number] => [Math.round(x), Math.round(y), Math.round(w), Math.round(h)];
  const headX = cx - headW / 2;
  return [
    { id: 'leg_l', label: 'Left leg', guide: box(cx - legW - 6, feet - legLen, legW, legLen), bone: 'thigh_l', z: 0, required: true },
    { id: 'leg_r', label: 'Right leg', guide: box(cx + 6, feet - legLen, legW, legLen), bone: 'thigh_r', z: 1, required: true },
    { id: 'arm_l', label: 'Left arm', guide: box(cx - torsoW / 2 - armW - 4, torsoTop + 20, armW, armH), bone: 'upper_arm_l', z: 2, required: true },
    { id: 'arm_r', label: 'Right arm', guide: box(cx + torsoW / 2 + 4, torsoTop + 20, armW, armH), bone: 'upper_arm_r', z: 3, required: true },
    { id: 'torso', label: 'Torso', guide: box(cx - torsoW / 2, torsoTop, torsoW, torsoH), bone: 'spine', z: 4, required: true },
    { id: 'hand_l', label: 'Left hand', guide: box(cx - torsoW / 2 - armW - 10, torsoTop + 20 + armH - 10, armW + 12, handH), bone: 'hand_l', z: 5, required: false },
    { id: 'hand_r', label: 'Right hand', guide: box(cx + torsoW / 2 - 2, torsoTop + 20 + armH - 10, armW + 12, handH), bone: 'hand_r', z: 6, required: false },
    { id: 'head', label: 'Head', guide: box(headX, top, headW, headH), bone: 'head', z: 7, required: true },
    { id: 'hair', label: 'Hair', guide: box(headX - 20, top - 20, headW + 40, headH * 0.55), bone: 'head', z: 8, required: false },
    { id: 'eyes', label: 'Eyes', guide: box(headX + headW * 0.15, top + headH * 0.38, headW * 0.7, headH * 0.2), bone: 'head', z: 9, required: true },
    { id: 'brows', label: 'Brows', guide: box(headX + headW * 0.15, top + headH * 0.28, headW * 0.7, headH * 0.1), bone: 'head', z: 10, required: false },
    { id: 'mouth', label: 'Mouth', guide: box(cx - headW * 0.22, top + headH * 0.68, headW * 0.44, headH * 0.16), bone: 'jaw', z: 11, required: true },
  ];
}

/** Adult guides, kept for callers that do not know the body type. */
export const RIG_PARTS: RigPart[] = rigParts(BODY_TYPES[0]!);

export const RIG_VIEWS = ['front', 'three_quarter', 'profile', 'back'] as const;

/** 12-shape viseme set used for lip-sync. */
export const VISEMES = ['rest', 'AI', 'E', 'O', 'U', 'MBP', 'FV', 'L', 'WQ', 'CDGKNRSThYZ', 'etc', 'smile'] as const;

export const EXPRESSIONS = ['happy', 'sad', 'angry', 'shocked', 'smug', 'scared', 'laughing', 'crying', 'confused'] as const;
