# Decision records

One file per decision: `NNNN-short-noun-phrase.md`, numbered in order. The format follows Nygard's ADRs: **Title, Status, Context, Decision, Consequences**.

Rules:
- **Every amendment to a base law** (`../SYSTEM.md` §5.0) is a decision record first. This covers adding, weakening or removing one. The amendment needs:
  - a stated rationale;
  - human code-owner approval;
  - a compatibility assessment (B9);
  - the updated mutant.

  This follows Spec Kit's constitution amendments.
- **Never edit an accepted decision's substance.** When it changes, write a new record and mark the old one `Superseded by NNNN`. The reasoning stays visible ("better to avoid either blind acceptance or blind reversal," Nygard).
- Statuses: `proposed`, `accepted`, `superseded by NNNN`, `rejected`.

| # | Decision | Status |
|---|---|---|
| [0001](0001-base-laws.md) | Base laws are set first and amended only by decision; add B9 Compatibility and B10 OneImplementation | proposed |
