"""House style and rig constraints added to every character prompt.

The style keeps every character on-model with the app's look (bold outlines,
flat colours, sitcom proportions). The rig constraints make the image usable
by the auto-rigger: one character, front view, neutral pose, plain ground.
"""
from __future__ import annotations

HOUSE_STYLE = (
    "original cartoon character in a prime-time animated sitcom style: bold clean black outlines, "
    "flat solid colours with no gradients, simple expressive face, slightly exaggerated proportions"
)
RIG_CONSTRAINTS = (
    "single character, full body, facing the viewer, neutral standing pose, arms slightly away from the body, "
    "mouth closed, plain light grey background, no text, no logos"
)
NEGATIVE = "no existing franchise characters, no real people, no trademarks, no watermark"


def character_prompt(user_prompt: str, refinements: list[str] | None = None) -> str:
    parts = [HOUSE_STYLE, f"character description: {user_prompt.strip()}"]
    for r in refinements or []:
        parts.append(f"change: {r.strip()}")
    parts += [RIG_CONSTRAINTS, NEGATIVE]
    return ". ".join(parts)


def background_prompt(user_prompt: str, aspect: str) -> str:
    framing = "wide establishing shot" if aspect in ("16:9", "wide") else "tall vertical framing"
    return ". ".join(
        [
            "background art for a prime-time animated sitcom: bold outlines, flat colours, simple shapes",
            f"scene: {user_prompt.strip()}",
            f"{framing}, eye-level camera, clear floor area for characters to stand, no people, no characters, no text",
        ]
    )


# Sheets for auto-rig v1. Each sheet is a strict grid so cells can be cut out
# by position. The reference image (the approved design) keeps the character on-model.
SHEET_COMMON = (
    "same character as the reference image, identical design, colours and proportions, "
    "bold clean black outlines, flat colours, plain light grey background, no text, no labels, no borders between cells"
)

TURNAROUND_VIEWS = ["front", "three_quarter", "profile", "back"]


def turnaround_prompt() -> str:
    return (
        "character turnaround sheet: exactly 4 full-body poses side by side in one row, evenly spaced and the same height, "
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
