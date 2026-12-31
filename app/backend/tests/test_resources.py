from __future__ import annotations

import re
from pathlib import Path

import yaml

from life_helper.copilot_integration.system_prompt import BASE_RULES

RESOURCES = Path(__file__).resolve().parents[1] / "src" / "life_helper" / "resources"


def test_skills_have_valid_frontmatter():
    skills = sorted((RESOURCES / "skills").glob("*/SKILL.md"))
    assert {p.parent.name for p in skills} == {"memory-keeper", "furusato-nozei", "life-plan", "investment"}
    for path in skills:
        text = path.read_text(encoding="utf-8")
        assert text.startswith("---\n"), path
        meta = yaml.safe_load(text.split("---", 2)[1])
        assert meta["name"] == path.parent.name
        assert len(meta["description"]) > 20


def test_seed_and_params_present():
    assert (RESOURCES / "seed" / "INDEX.md").exists()
    assert (RESOURCES / "seed" / "profile" / "about-me.md").exists()
    for year in ("2025", "2026"):
        params = yaml.safe_load((RESOURCES / "tax_params" / f"{year}.yaml").read_text(encoding="utf-8"))
        assert params["year"] == int(year) and params["sources"] and params["capital_gains_tax_rate"] == 0.20315
        assert "nisa" not in params
    for broker in ("sbi", "rakuten"):
        mapping = yaml.safe_load((RESOURCES / "broker_csv" / f"{broker}.yaml").read_text(encoding="utf-8"))
        assert set(mapping["required"]) <= set(mapping["columns"])


def test_memory_skill_uses_consistent_dated_records():
    skill = (RESOURCES / "skills" / "memory-keeper" / "SKILL.md").read_text(encoding="utf-8")
    record = re.compile(r"^- .+ \| 記録日: \d{4}-\d{2}-\d{2} \| 出典: 会話(?: \| 期間: .+)?$")
    examples = re.findall(r"`(- .+ \| 記録日: .+?)`", skill)

    assert "## 現在" in skill and "## 履歴" in skill
    assert len(examples) == 2 and all(record.fullmatch(line) for line in examples)
    assert "`置換日: YYYY-MM-DD`" in skill
    assert "通常の回答では `## 現在` を使い" in BASE_RULES
    assert "`## 履歴` を参照してください" in BASE_RULES
    for guidance in (BASE_RULES, skill):
        assert "`## 現在` がない旧形式のファイル" in guidance
        assert "更新済みの古い内容を除き、現行の事実を通常の回答にも使" in guidance
