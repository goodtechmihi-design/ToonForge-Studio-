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

export const RIG_PARTS: RigPart[] = [
  { id: 'leg_l', label: 'Left leg', guide: [400, 640, 100, 300], bone: 'thigh_l', z: 0, required: true },
  { id: 'leg_r', label: 'Right leg', guide: [524, 640, 100, 300], bone: 'thigh_r', z: 1, required: true },
  { id: 'arm_l', label: 'Left arm', guide: [260, 400, 120, 260], bone: 'upper_arm_l', z: 2, required: true },
  { id: 'arm_r', label: 'Right arm', guide: [644, 400, 120, 260], bone: 'upper_arm_r', z: 3, required: true },
  { id: 'torso', label: 'Torso', guide: [372, 380, 280, 300], bone: 'spine', z: 4, required: true },
  { id: 'hand_l', label: 'Left hand', guide: [250, 640, 100, 90], bone: 'hand_l', z: 5, required: false },
  { id: 'hand_r', label: 'Right hand', guide: [674, 640, 100, 90], bone: 'hand_r', z: 6, required: false },
  { id: 'head', label: 'Head', guide: [392, 100, 240, 270], bone: 'head', z: 7, required: true },
  { id: 'hair', label: 'Hair', guide: [372, 70, 280, 160], bone: 'head', z: 8, required: false },
  { id: 'eyes', label: 'Eyes', guide: [432, 190, 160, 60], bone: 'head', z: 9, required: true },
  { id: 'brows', label: 'Brows', guide: [432, 160, 160, 34], bone: 'head', z: 10, required: false },
  { id: 'mouth', label: 'Mouth', guide: [462, 280, 100, 50], bone: 'jaw', z: 11, required: true },
];

export const RIG_VIEWS = ['front', 'three_quarter', 'profile', 'back'] as const;

/** 12-shape viseme set used for lip-sync. */
export const VISEMES = ['rest', 'AI', 'E', 'O', 'U', 'MBP', 'FV', 'L', 'WQ', 'CDGKNRSThYZ', 'etc', 'smile'] as const;

export const EXPRESSIONS = ['happy', 'sad', 'angry', 'shocked', 'smug', 'scared', 'laughing', 'crying', 'confused'] as const;
