"""Live smoke test against the real image provider and lookalike judge, no database.

  IMAGE_PROVIDER=openai OPENAI_API_KEY=... python -I scripts/live_sample.py OUT_DIR [--types man,girl] [--rig]

For each body type: generates 1 option from the starter example, runs the
lookalike check, and with --rig also builds the turnaround and cuts the 4 views.
Writes PNGs and a summary.json to OUT_DIR.
"""
from __future__ import annotations

import argparse
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from toonforge_workers.figures import cut_figures  # noqa: E402
from toonforge_workers.imagegen import ImageRequest, provider_from_env  # noqa: E402
from toonforge_workers.originality import judge_from_env  # noqa: E402
from toonforge_workers.style import BODY_TYPES, TURNAROUND_VIEWS, character_prompt, turnaround_prompt  # noqa: E402

EXAMPLES = {
    "man": "A tall, lazy dad in his 40s with a round belly, stubble, a teal polo shirt and a goofy grin",
    "woman": "A sharp-witted mom in her late 30s with curly auburn hair in a messy bun, a mustard cardigan and reading glasses pushed up on her head",
    "young_man": "A lanky 23-year-old barista with a shaggy undercut, a plum hoodie, ripped jeans and an over-confident smirk",
    "young_woman": "A 21-year-old college student with long box braids, a coral bomber jacket, oversized headphones and a deadpan stare",
    "teen_boy": "A 14-year-old skateboarder with a buzz cut, braces, a baggy teal t-shirt and scabbed knees",
    "teen_girl": "A 15-year-old overachiever with a high ponytail, a plum blazer covered in club badges and a clipboard",
    "boy": "A 7-year-old with wild red curls, freckles, a dinosaur t-shirt, mismatched socks and a gap-toothed grin",
    "girl": "A 6-year-old with two puffy pigtails, round cheeks, a mustard raincoat, rain boots and a mischievous look",
}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--types", default=",".join(BODY_TYPES))
    ap.add_argument("--rig", action="store_true")
    args = ap.parse_args()
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    images, judge = provider_from_env(), judge_from_env()
    summary = []
    for bt in [t for t in args.types.split(",") if t]:
        png = images.generate(ImageRequest(prompt=character_prompt(EXAMPLES[bt], body_type=bt), n=1))[0]
        (out / f"{bt}.png").write_bytes(png)
        v = judge.check(png)
        row = {"body_type": bt, "verdict": v.verdict, "score": v.score, "resembles": v.resembles, "reason": v.reason}
        if args.rig:
            sheet = images.generate(ImageRequest(prompt=turnaround_prompt(), n=1, width=1536, height=1024, reference_png=png))[0]
            (out / f"{bt}-turnaround.png").write_bytes(sheet)
            views = cut_figures(sheet, 4)
            row["views_cut"] = views is not None
            for name, v_png in zip(TURNAROUND_VIEWS, views or []):
                (out / f"{bt}-{name}.png").write_bytes(v_png)
        summary.append(row)
        print(json.dumps(row))
    (out / "summary.json").write_text(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
