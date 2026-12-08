# Decision records

One file per decision: `NNNN-short-noun-phrase.md`, numbered in order. The format follows Nygard's ADRs: **Title, Status, Context, Decision, Consequences**.

Rules:
- **Every amendment to a base law** (`../SYSTEM.md` §5) is a decision record first. This covers adding, weakening or removing one. The amendment needs:
  - a stated rationale;
  - human code-owner approval;
  - a compatibility assessment (law 14);
  - the updated mutant.

  This follows Spec Kit's constitution amendments.
- **Never edit an accepted decision's substance.** When it changes, write a new record and mark the old one `Superseded by NNNN`. The reasoning stays visible ("better to avoid either blind acceptance or blind reversal," Nygard).
- Statuses: `proposed`, `accepted`, `superseded by NNNN`, `rejected`.

| # | Decision | Status |
|---|---|---|
| [0001](0001-base-laws.md) | Base laws are set first and amended only by decision; add B9 Compatibility and B10 OneImplementation | proposed; numbering superseded by 0002 |
| [0002](0002-merged-base-laws.md) | One base-law list: the v2 blueprint's laws 1–9 plus our laws 10–15; old S/L/B IDs retired | proposed |
| [0003](0003-local-first-v0.md) | v0 is local-first: Pi runs in the daemon behind a host seam; one writer per chat; cloud host and relay later | proposed |
