"""House style and rig constraints added to every character prompt.

The style keeps every character on-model with the app's look (bold outlines,
flat colours, sitcom proportions). The rig constraints make the image usable
by the auto-rigger: one character, front view, neutral pose, plain ground.
"""
from __future__ import annotations

# ToonForge's own house look. It is described by its drawing rules only, never
# by reference to any show, studio or character, and it deliberately avoids the
# best-known conventions of existing TV cartoons (round white eyes with dot
# pupils, overbite jaws, yellow or peach default skin, four-finger hands).
HOUSE_STYLE = (
    "original ToonForge house-style cartoon character. Drawing rules: chunky rounded-rectangle head and body shapes; "
    "head about one third of the total height; large almond-shaped eyes with coloured irises and a single white highlight, "
    "eyelids always visible; small rounded triangle nose; wide expressive mouth drawn as a single curve; "
    "thick even dark-brown outlines (not black) with slightly rounded line ends; flat colours from a warm limited palette "
    "(teal, coral, mustard, plum, cream) with one cel-shadow tone per colour; varied natural skin tones; five fingers on each hand"
)
RIG_CONSTRAINTS = (
    "single character, full body, facing the viewer, neutral standing pose, arms slightly away from the body, "
    "mouth closed, plain light grey background, no text, no logos"
)
NEGATIVE = (
    "must not resemble any existing cartoon, TV show, film, comic, game or mascot character, or any real person; "
    "no round white circle eyes with dot pupils, no trademarks, no watermark"
)


# Body types: proportions per age group, kept in step with packages/shared/src/rig.ts.
BODY_TYPES: dict[str, dict[str, str]] = {
    "man": {"template": "tf_adult_v1", "phrase": "an adult man; adult proportions, head about 3.3 heads tall overall"},
    "woman": {"template": "tf_adult_v1", "phrase": "an adult woman; adult proportions, head about 3.3 heads tall overall"},
    "young_man": {"template": "tf_young_adult_v1", "phrase": "a young man in his early twenties; slim young-adult proportions, about 3.3 heads tall"},
    "young_woman": {"template": "tf_young_adult_v1", "phrase": "a young woman in her early twenties; slim young-adult proportions, about 3.3 heads tall"},
    "teen_boy": {"template": "tf_teen_v1", "phrase": "a teenage boy around 14; gangly teen proportions, about 3 heads tall, shorter than an adult"},
    "teen_girl": {"template": "tf_teen_v1", "phrase": "a teenage girl around 14; gangly teen proportions, about 3 heads tall, shorter than an adult"},
    "boy": {"template": "tf_child_v1", "phrase": "a young boy around 7; child proportions, big head about 2.5 heads tall overall, short limbs, round cheeks"},
    "girl": {"template": "tf_child_v1", "phrase": "a young girl around 7; child proportions, big head about 2.5 heads tall overall, short limbs, round cheeks"},
}
MINOR_TYPES = {"teen_boy", "teen_girl", "boy", "girl"}
MINOR_SAFETY = "age-appropriate, wholesome, fully clothed in everyday kids' clothing, innocent cartoon portrayal"


def template_for(body_type: str | None) -> str:
    return BODY_TYPES.get(body_type or "man", BODY_TYPES["man"])["template"]


def character_prompt(user_prompt: str, refinements: list[str] | None = None, body_type: str | None = None) -> str:
    bt = BODY_TYPES.get(body_type or "man", BODY_TYPES["man"])
    parts = [HOUSE_STYLE, f"the character is {bt['phrase']}", f"character description: {user_prompt.strip()}"]
    if (body_type or "man") in MINOR_TYPES:
        parts.append(MINOR_SAFETY)
    for r in refinements or []:
        parts.append(f"change: {r.strip()}")
    parts += [RIG_CONSTRAINTS, NEGATIVE]
    return ". ".join(parts)


def background_prompt(user_prompt: str, aspect: str) -> str:
    framing = "wide establishing shot" if aspect in ("16:9", "wide") else "tall vertical framing"
    return ". ".join(
        [
            "original ToonForge house-style cartoon background: thick even dark-brown outlines, flat warm limited palette "
            "(teal, coral, mustard, plum, cream), chunky rounded shapes, one cel-shadow tone per colour",
            f"scene: {user_prompt.strip()}",
            f"{framing}, eye-level camera, clear floor area for characters to stand, no people, no characters, no text",
        ]
    )


# Sheets for auto-rig v1. Each sheet is a strict grid so cells can be cut out
# by position. The reference image (the approved design) keeps the character on-model.
SHEET_COMMON = (
    "same character as the reference image, identical design, colours and proportions, keep the reference's drawing style exactly, "
    "plain light grey background, no text, no labels, no borders between cells"
)

TURNAROUND_VIEWS = ["front", "three_quarter", "profile", "back"]


def turnaround_prompt() -> str:
    return (
        "character turnaround sheet: exactly 4 full-body poses side by side in one row, evenly spaced with clear empty space between figures, the same height, "
        "left to right: front view, three-quarter view facing right, side profile facing right, back view. Neutral standing pose. "
        + SHEET_COMMON
    )


def expressions_prompt(expressions: list[str]) -> str:
    cells = ", ".join(f"{i + 1}. {e}" for i, e in enumerate(expressions))
    return (
        f"expression sheet: a 3 by 3 grid of head-and-shoulders portraits, front view, same size and position in every cell, "
        f"reading left to right, top to bottom: {cells}. Exaggerated sitcom cartoon acting. " + SHEET_COMMON
    )


def mouths_prompt(visemes: list[str], descriptions: dict[str, str]) -> str:
    cells = ", ".join(f"{i + 1}. {descriptions.get(v, v)}" for i, v in enumerate(visemes))
    return (
        "lip-sync mouth chart: a 4 by 3 grid (4 columns, 3 rows) of the character's mouth only, front view, centred in each cell, "
        f"same scale in every cell, reading left to right, top to bottom: {cells}. " + SHEET_COMMON
    )


VISEME_DESCRIPTIONS = {
    "rest": "mouth closed and relaxed",
    "AI": "mouth wide open as in 'ah'",
    "E": "mouth open wide and flat as in 'ee'",
    "O": "round open mouth as in 'oh'",
    "U": "small pursed round mouth as in 'oo'",
    "MBP": "lips pressed together",
    "FV": "top teeth on the lower lip",
    "L": "mouth open with tongue touching the top teeth",
    "WQ": "lips pushed forward in a small circle",
    "CDGKNRSThYZ": "teeth together, lips slightly open",
    "etc": "mouth slightly open, relaxed",
    "smile": "closed-mouth smile",
}
