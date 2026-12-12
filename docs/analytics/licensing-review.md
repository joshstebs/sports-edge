# Licensing review: public sports repositories

Scope: repositories named in the brief plus the most relevant public projects for
the four supported leagues. Licenses were checked on the repository pages on
**2026-11-28**. License text, not the README badge, governs reuse; re-verify before
copying any code verbatim.

## Summary

| Repository | License | Useful for | Reuse posture |
| --- | --- | --- | --- |
| `joseportilloj17/BetIQ` | **MIT** | de-vig as a separate step, CLV tracking, settlement | Concept reuse; already credited in `server/src/lib/devig.ts` |
| `WFord26/BetTrack` | **MIT** | bet tracking schema, SGP slip UX, odds history | Concept/diagram reuse; attribute |
| `georgedouzas/sports-betting` | **MIT** | dataloader/bettor separation, backtest discipline | Architecture ideas; Python, so no code moved |
| `nflverse/nflfastR` | **MIT** | EPA/CPOE definitions, play-by-play schema | Data-model ideas; R |
| `jldbc/pybaseball` | **MIT** | Statcast/BR/FanGraphs acquisition | Data-source reference; Python |
| `JohnGavin/footbet` | **MIT** | Dixon-Coles, Elo, Kelly for soccer | Out of league scope |
| `ianalloway/awesome-sports-betting` | **MIT** | index of tools and papers | Reference list only |

All seven are permissive (MIT). None is copyleft, so none forces SportsEdge to be
relicensed, provided the MIT copyright notice and permission text travel with any
copied source.

## What was actually reused

**No source code was copied into `server/src/lib/analytics`.** Every algorithm there
is a standard published method implemented from its definition:

| Method | Origin | Where |
| --- | --- | --- |
| Wilson score interval | Wilson (1927) | `intervals.ts` |
| Clopper-Pearson interval | Clopper & Pearson (1934) | `intervals.ts` |
| Pool-adjacent-violators | Barlow et al. (1972) | `calibration.ts` |
| Platt scaling | Platt (1999) | `calibration.ts` |
| James-Stein shrinkage | James & Stein (1961) | `shrinkage.ts` |
| Empirical Bayes beta-binomial | standard actuarial/EB practice | `shrinkage.ts` |
| Tukey fences, Hampel filter | Tukey (1977), Hampel (1974) | `outliers.ts` |
| log5 | Bill James (1981) | `opponent.ts` |
| Frechet-Hoeffding bounds | Frechet (1951), Hoeffding (1940) | `correlation.ts` |
| Gaussian copula joint probability | standard | `correlation.ts` |
| Brier score / skill score | Brier (1950), Murphy (1973) | `calibration.ts` |
| Power / additive de-vig | standard market practice | `market.ts` |

These are mathematical results, not implementations, so they carry no license
obligation. Attribution in this document is courtesy, not requirement.

The one pre-existing adaptation is `server/src/lib/devig.ts`, which states in its
header that the concept came from the BetIQ fork and is MIT licensed. That
attribution should be kept if the file moves.

## Obligations if code is copied later

For MIT material:

1. Include the original copyright line and the MIT permission text in a
   `THIRD_PARTY_NOTICES.md` at the repository root.
2. Keep the notice with the copied files, not only at the project root.
3. Do not imply endorsement by the original authors.

## Repositories that are not usable

- `BetIQ` and `BetTrack` are MIT, but their bundled data files and screenshots may
  carry separate terms; check before redistributing assets.
- Any repository without a `LICENSE` file is **all rights reserved** by default.
  Several "sports betting model" repositories fall in this bucket; they were
  excluded from consideration regardless of quality.
- Repositories that ship scraped sportsbook odds as fixtures are a data-licensing
  problem, not a code-licensing one. Historical odds are also the exact input the
  backtesting protocol forbids inventing.

## Private repositories

`High-Five`, `HMbet`, `sportsplse` and `SportsPulse-Alt` are private and were not
cloned or inspected in this pass. Because they are the owner's own code, moving
`lib/analytics` into them is a normal internal reuse with no external obligation.
If any of them vendored MIT code from a third party, the notices above still apply
to that code.

## Recommendation

Keep using concept-level reuse with explicit credit (as `devig.ts` already does),
and treat `lib/analytics` as the single place where statistical methods live. That
keeps the licensing surface small: one folder, no third-party source, one
notices file if that ever changes.
