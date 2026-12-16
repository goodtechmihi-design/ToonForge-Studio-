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
